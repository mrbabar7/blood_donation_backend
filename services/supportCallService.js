const mongoose = require("mongoose");
const SupportCall = require("../models/supportCallModel");
const Call = require("../models/callModel");
const User = require("../models/userMode");
const Admin = require("../models/adminModel");
const { Donor } = require("../models/formModel");
const availability = require("./supportAvailability");

// In-app support calling: an app user rings the support team, any available agent answers in the
// dashboard, and audio flows peer-to-peer (WebRTC) — the server only relays signalling.
//
//   user  --support_call:request-->  server --support_call:incoming--> every available agent
//   agent --support_call:accept (ack)--> server --support_call:accepted--> user
//   user  --support_call:offer-->  agent   ;  agent --support_call:answer--> user   (+ ICE both ways)
//   either --support_call:end--> server --support_call:ended--> the other side
//
// The first agent to accept wins atomically (ringing -> active); everyone else gets support_call:taken.
//
// Before calling, the app watches availability:
//   user  --support_call:watch (ack)--> server --support_call:availability--> user, on every change
// Who counts as available is decided in services/supportAvailability.js, and again for each call.

const RING_MS = 60 * 1000;
const { ADMIN_ROOM, WATCH_ROOM } = availability;
const SWEEP_MS = Number(process.env.SUPPORT_CALL_SWEEP_MS) || 10 * 1000;
// A dashboard that drops mid-call has this long to come back before the call ends.
const AGENT_GRACE_MS = Number(process.env.SUPPORT_AGENT_GRACE_MS) || 10 * 1000;
// A live call whose dashboard no server has seen for this long is closed.
const AGENT_LOST_MS = SWEEP_MS * 4;
// How long callers keep ringing after the last free agent went (a dashboard refresh takes a moment).
const RING_GRACE_MS = Number(process.env.SUPPORT_RING_GRACE_MS) || 4000;
// A caller whose phone changes network while it rings has this long to come back (support_call:resume).
const CALLER_GRACE_MS = Number(process.env.SUPPORT_CALLER_GRACE_MS) || 12 * 1000;

let ioRef = null;
const emitAdmins = (event, payload) => { if (ioRef) ioRef.to(ADMIN_ROOM).emit(event, payload); };
const emitUserRoom = (userId, event, payload) => { if (ioRef) ioRef.to(String(userId)).emit(event, payload); };

const publicCall = (c) => ({
  callId: String(c._id), userId: String(c.userId), userName: c.userName, userRole: c.userRole, status: c.status,
  startedAt: c.startedAt, agentId: c.agentId ? String(c.agentId) : null, agentName: c.agentName,
});

async function endCall(call, reason, endedBy) {
  const now = new Date();
  const wasActive = call.status === "active";
  const update = {
    status: wasActive ? "completed" : call.status === "ringing" ? (reason === "caller_cancelled" ? "cancelled" : "missed") : call.status,
    endedAt: now, endReason: reason,
    durationSeconds: wasActive && call.answeredAt ? Math.max(0, Math.round((now - call.answeredAt) / 1000)) : 0,
  };
  const updated = await SupportCall.findOneAndUpdate({ _id: call._id, status: { $in: ["ringing", "active"] } }, { $set: update }, { new: true });
  if (!updated) return null; // already finished by someone else
  const payload = { ...publicCall(updated), reason, endedBy };
  emitUserRoom(updated.userId, "support_call:ended", payload);
  if (updated.agentSocketId && ioRef) ioRef.to(updated.agentSocketId).emit("support_call:ended", payload);
  emitAdmins("support_call:updated", payload);
  require("./callHistory").publishSupport(updated);
  if (wasActive) availability.refresh();
  return updated;
}

/** The caller's account is being deleted: a ringing or running call ends for both sides. */
async function endForUser(userId) {
  for (const call of await SupportCall.find({ userId, status: { $in: ["ringing", "active"] } })) {
    await endCall(call, call.status === "ringing" ? "caller_cancelled" : "account_deleted", "user");
  }
}

/** Nobody can pick up: the call is logged as missed so the team sees it and can call back. */
async function endUnanswerable(call) {
  const ended = await endCall(call, "no_agents", "system");
  if (ended) emitAdmins("support_call:missed", { ...publicCall(ended), reason: "no_agents" });
}

// Calls ringing for people connected to this server.
const ringingHere = async () => (await SupportCall.find({ status: "ringing", expiresAt: { $gt: new Date() } }).limit(50))
  .filter((c) => ioRef.sockets.sockets.has(c.userSocketId));

let ringCheck = null;
availability.onChange(async ({ state, agents }) => {
  if (state === "available") {
    // An agent who just became free, or came back, hears the calls that are still ringing.
    const sockets = agents.filter((a) => a.free).map((a) => ioRef.sockets.sockets.get(a.socketId)).filter(Boolean);
    if (!sockets.length) return;
    const ringing = await SupportCall.find({ status: "ringing", expiresAt: { $gt: new Date() } }).sort({ startedAt: 1 }).limit(20);
    for (const s of sockets) for (const c of ringing) ring(s, c);
  } else if ((state === "busy" || state === "unavailable") && !ringCheck && (await ringingHere()).length) {
    ringCheck = setTimeout(async () => {
      try {
        const now = await availability.evaluate();
        if (now.state === "busy" || now.state === "unavailable") for (const c of await ringingHere()) await endUnanswerable(c);
      } catch (err) { console.error("[support_call] ring check failed:", err.message); } finally { ringCheck = null; }
    }, RING_GRACE_MS);
  }
});

/** Rings one dashboard connected to this server, once for each call. */
function ring(socket, call) {
  const id = String(call._id);
  socket.supportRung = socket.supportRung || new Set();
  if (socket.supportRung.has(id)) return;
  socket.supportRung.add(id);
  socket.emit("support_call:incoming", publicCall(call));
}

/**
 * A dashboard signed in or reconnected. `client.callId` is the call its page is still showing:
 * the call moves to this connection when it is still live. Returns the agent's status.
 */
async function agentJoined(socket, admin, client) {
  const c = client && typeof client === "object" ? client : {};
  socket.data.answersPing = c.answersPing === true;
  let callId = null;
  if (typeof c.callId === "string" && mongoose.isValidObjectId(c.callId)) {
    const call = await SupportCall.findOneAndUpdate(
      { _id: c.callId, agentId: admin._id, status: "active" },
      { $set: { agentSocketId: socket.id, agentSeenAt: new Date() } }, { new: true });
    if (call) callId = String(call._id);
  }
  availability.refresh();
  return { available: admin.supportStatus !== "away", callId };
}

function register(io, socket) {
  ioRef = io;

  // ---------------------------------------------------------------- user side
  // Help Center is open: answer now, and send every change until it closes or the phone disconnects.
  socket.on("support_call:watch", async (_payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    if (!socket.userId) return reply({ state: "unknown" });
    socket.join(WATCH_ROOM);
    reply({ state: (await availability.current()).state });
  });
  socket.on("support_call:unwatch", () => socket.leave(WATCH_ROOM));

  socket.on("support_call:request", async (_payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    try {
      const userId = socket.userId;
      if (!userId) return reply({ ok: false, reason: "not_signed_in" });
      // Worked out again now, whatever the app was showing.
      const { state, agents } = await availability.evaluate();
      if (state === "disabled") return reply({ ok: false, reason: "disabled", message: "Support calls are currently unavailable." });

      const user = await User.findById(userId).select("name isBanned");
      if (!user) return reply({ ok: false, reason: "not_signed_in" });

      // One live call per user.
      const existing = await SupportCall.findOne({ userId, status: { $in: ["ringing", "active"] } });
      if (existing) {
        if (existing.status === "ringing" && existing.expiresAt > new Date()) return reply({ ok: true, callId: String(existing._id), alreadyRinging: true });
        await endCall(existing, "superseded", "system");
      }

      if (await Call.exists({ liveUsers: userId })) return reply({ ok: false, reason: "in_call", message: "You are already in a call." });

      const isDonor = !!(await Donor.exists({ userId }));
      const now = new Date();
      const call = await SupportCall.create({
        userId, userName: user.name, userRole: isDonor ? "donor" : "seeker",
        startedAt: now, expiresAt: new Date(now.getTime() + RING_MS), userSocketId: socket.id,
      });

      const free = agents.filter((a) => a.free);
      if (free.length === 0) {
        await endUnanswerable(call);
        availability.refresh(); // the app was showing something else
        return reply({ ok: false, reason: "no_agents", state, message: "No support agent is available right now. Please try again shortly or send us a message." });
      }

      const payload = publicCall(call);
      for (const a of free) {
        const here = io.sockets.sockets.get(a.socketId);
        if (here) ring(here, call);
        else io.to(a.socketId).emit("support_call:incoming", payload);
      }
      emitAdmins("support_call:updated", payload);
      reply({ ok: true, callId: String(call._id), ringSeconds: RING_MS / 1000 });
    } catch (err) {
      console.error("[support_call] request failed:", err.message);
      reply({ ok: false, reason: "error", message: "Couldn't start the call. Please try again." });
    }
  });

  socket.on("support_call:cancel", async ({ callId } = {}) => {
    try {
      const call = await SupportCall.findOne({ _id: callId, userId: socket.userId });
      if (call) await endCall(call, "caller_cancelled", "user");
    } catch (err) { console.error("[support_call] cancel failed:", err.message); }
  });

  // The phone connected again during a call: which state it is in now, and where to reach it.
  socket.on("support_call:resume", async ({ callId } = {}, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    try {
      if (!socket.userId || !mongoose.isValidObjectId(callId)) return reply({ ok: false });
      const call = await SupportCall.findOneAndUpdate(
        { _id: callId, userId: socket.userId, status: { $in: ["ringing", "active"] } }, { $set: { userSocketId: socket.id } }, { new: true });
      reply(call ? { ok: true, status: call.status, agentName: call.agentName } : { ok: false });
    } catch (err) {
      console.error("[support_call] resume failed:", err.message);
      reply({ ok: false, reason: "error" });
    }
  });

  // ---------------------------------------------------------------- agent side
  // The agent's choice is kept on the account, so a refresh, a reconnection or a new sign-in keeps it.
  socket.on("support_call:set_available", async ({ available } = {}, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    try {
      if (!socket.data || !socket.data.adminId || !socket.data.canTakeCalls) return reply({ ok: false, reason: "forbidden" });
      const on = available !== false;
      await Admin.updateOne({ _id: socket.data.adminId }, { $set: { supportStatus: on ? "available" : "away" } });
      reply({ ok: true, available: on });
      availability.refresh();
    } catch (err) {
      console.error("[support_call] status change failed:", err.message);
      reply({ ok: false, reason: "error" });
    }
  });

  socket.on("support_call:accept", async ({ callId } = {}, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    try {
      if (!socket.data || !socket.data.adminId || !(await availability.mayTakeCalls(socket))) return reply({ ok: false, reason: "forbidden", message: "Your account can't take support calls right now. Sign in again." });
      const busy = { ok: false, reason: "busy", message: "You're already on a call." };
      if (await SupportCall.exists({ status: "active", agentId: socket.data.adminId })) return reply(busy);
      const now = new Date();
      const call = await SupportCall.findOneAndUpdate(
        { _id: callId, status: "ringing", expiresAt: { $gt: now } },
        { $set: { status: "active", answeredAt: now, agentSeenAt: now, agentId: socket.data.adminId, agentName: socket.data.adminName || "Support", agentSocketId: socket.id } },
        { new: true }
      ).catch((err) => { if (err.code === 11000) return "busy"; throw err; });
      if (call === "busy") return reply(busy); // the same agent answered another call at that moment
      if (!call) return reply({ ok: false, reason: "taken", message: "Someone else already answered, or the caller hung up." });
      if (!socket.connected) return void (await endCall(call, "agent_disconnected", "system"));
      availability.refresh();
      await SupportCall.updateOne({ _id: call._id }, { $set: { waitSeconds: Math.max(0, Math.round((call.answeredAt - call.startedAt) / 1000)) } });

      emitUserRoom(call.userId, "support_call:accepted", { callId: String(call._id), agentName: call.agentName });
      emitAdmins("support_call:taken", { callId: String(call._id), byAdminId: String(call.agentId), byName: call.agentName });
      reply({ ok: true, call: publicCall(call) });
    } catch (err) {
      console.error("[support_call] accept failed:", err.message);
      reply({ ok: false, reason: "error" });
    }
  });

  // ---------------------------------------------------------------- shared
  socket.on("support_call:end", async ({ callId } = {}) => {
    try {
      const call = await SupportCall.findById(callId);
      if (!call) return;
      const isUser = socket.userId && String(call.userId) === String(socket.userId);
      const isAgent = socket.data && socket.data.adminId && String(call.agentId) === String(socket.data.adminId);
      if (!isUser && !isAgent) return;
      await endCall(call, isUser && call.status === "ringing" ? "caller_cancelled" : "ended", isUser ? "user" : "agent");
    } catch (err) { console.error("[support_call] end failed:", err.message); }
  });

  // WebRTC relay. The server checks both ends belong to this very call before forwarding anything.
  const relay = (event) => socket.on(event, async (data = {}) => {
    try {
      const { callId } = data;
      const call = await SupportCall.findOne({ _id: callId, status: "active" }).select("userId agentId agentSocketId");
      if (!call) return;
      const fromUser = socket.userId && String(call.userId) === String(socket.userId);
      const fromAgent = socket.data && socket.data.adminId && String(call.agentId) === String(socket.data.adminId) && call.agentSocketId === socket.id;
      if (fromUser) { if (call.agentSocketId) io.to(call.agentSocketId).emit(event, data); }
      else if (fromAgent) emitUserRoom(call.userId, event, data);
    } catch (err) { console.error(`[support_call] ${event} relay failed:`, err.message); }
  });
  ["support_call:offer", "support_call:answer", "support_call:ice"].forEach(relay);

  socket.on("disconnect", async () => {
    try {
      // Caller dropped while still ringing and stays away -> cancel. A live call survives a signalling blip (media is P2P).
      if (socket.userId) {
        setTimeout(async () => {
          try {
            const ringing = await SupportCall.findOne({ userId: socket.userId, status: "ringing", userSocketId: socket.id });
            if (ringing) await endCall(ringing, "caller_cancelled", "user");
          } catch (err) { console.error("[support_call] disconnect cleanup failed:", err.message); }
        }, CALLER_GRACE_MS).unref();
      }
      // The agent's dashboard went away mid-call. If it doesn't come back (agentJoined moves the
      // call to the new connection), end it so the caller isn't left hanging.
      if (socket.data && socket.data.adminId) {
        availability.refresh();
        setTimeout(async () => {
          try {
            for (const c of await SupportCall.find({ status: "active", agentSocketId: socket.id })) await endCall(c, "agent_disconnected", "system");
          } catch (err) { console.error("[support_call] disconnect cleanup failed:", err.message); }
        }, AGENT_GRACE_MS).unref();
      }
    } catch (err) { console.error("[support_call] disconnect cleanup failed:", err.message); }
  });
}

/** Renews live calls whose dashboard is connected here, and closes those no server has renewed. */
async function renewLiveCalls() {
  const here = [...ioRef.sockets.sockets.values()].filter((s) => s.data && s.data.adminId).map((s) => s.id);
  // Straight to the collection: this is not a change staff need their pages refreshed for.
  if (here.length) await SupportCall.collection.updateMany({ status: "active", agentSocketId: { $in: here } }, { $set: { agentSeenAt: new Date() } });
  const lost = new Date(Date.now() - AGENT_LOST_MS);
  const stale = await SupportCall.find({ status: "active", $or: [{ agentSeenAt: { $lt: lost } }, { agentSeenAt: null, answeredAt: { $lt: lost } }] }).limit(50);
  for (const c of stale) await endCall(c, "agent_disconnected", "system");
}

// Marks unanswered calls "missed" once their ring window is over, closes calls whose agent is gone,
// and checks availability again for anything that changes without a socket event (a role edited, a
// session ended, another server stopped).
function startSweeper(io) {
  ioRef = io;
  availability.attach(io);
  setInterval(async () => {
    try {
      await renewLiveCalls();
      availability.refresh();
      const due = await SupportCall.find({ status: "ringing", expiresAt: { $lte: new Date() } }).limit(50);
      for (const call of due) {
        const ended = await endCall(call, "no_answer", "system");
        if (!ended) continue;
        emitAdmins("support_call:missed", { ...publicCall(ended), reason: "no_answer" });
        try {
          const { createNotification } = require("../controllers/notificationController");
          await createNotification({ userId: ended.userId, title: "We missed your call", message: "Sorry — our team couldn't pick up. Message us in Help Center and we'll get back to you.", link: "/help-center", emailCopy: false });
        } catch (_) { /* best-effort */ }
      }
    } catch (err) { console.error("[support_call] sweeper failed:", err.message); }
  }, SWEEP_MS).unref();
}

module.exports = { register, endForUser, startSweeper, agentJoined, publicCall };
