const SupportCall = require("../models/supportCallModel");
const User = require("../models/userMode");
const Admin = require("../models/adminModel");
const PlatformSettings = require("../models/platformSettingsModel");
const { Donor } = require("../models/formModel");
const { permissionsFor, ensureRolesFresh, PERMISSIONS } = require("../config/adminPermissions");

// In-app support calling: an app user rings the support team, any available agent answers in the
// dashboard, and audio flows peer-to-peer (WebRTC) — the server only relays signalling.
//
//   user  --support_call:request-->  server --support_call:incoming--> every available agent
//   agent --support_call:accept (ack)--> server --support_call:accepted--> user
//   user  --support_call:offer-->  agent   ;  agent --support_call:answer--> user   (+ ICE both ways)
//   either --support_call:end--> server --support_call:ended--> the other side
//
// The first agent to accept wins atomically (ringing -> active); everyone else gets support_call:taken.

const RING_MS = 60 * 1000;
const ADMIN_ROOM = "admins";

let ioRef = null;
const emitAdmins = (event, payload) => { if (ioRef) ioRef.to(ADMIN_ROOM).emit(event, payload); };
const emitUserRoom = (userId, event, payload) => { if (ioRef) ioRef.to(String(userId)).emit(event, payload); };

// Sockets of staff who may take calls and haven't marked themselves away.
async function availableAgents() {
  if (!ioRef) return [];
  const sockets = await ioRef.in(ADMIN_ROOM).fetchSockets();
  return sockets.filter((s) => s.data && s.data.canTakeCalls && s.data.available !== false);
}

async function agentsOnline() {
  const a = await availableAgents();
  const ids = new Set(a.map((s) => s.data.adminId));
  return ids.size;
}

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
  return updated;
}

/** The caller's account is being deleted: a ringing or running call ends for both sides. */
async function endForUser(userId) {
  for (const call of await SupportCall.find({ userId, status: { $in: ["ringing", "active"] } })) {
    await endCall(call, call.status === "ringing" ? "caller_cancelled" : "account_deleted", "user");
  }
}

function register(io, socket) {
  ioRef = io;

  // ---------------------------------------------------------------- user side
  socket.on("support_call:request", async (_payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    try {
      const userId = socket.userId;
      if (!userId) return reply({ ok: false, reason: "not_signed_in" });
      const cfg = await PlatformSettings.findOne().select("supportCallsEnabled").lean();
      if (cfg && cfg.supportCallsEnabled === false) return reply({ ok: false, reason: "disabled", message: "Support calls are currently unavailable." });

      const user = await User.findById(userId).select("name isBanned");
      if (!user) return reply({ ok: false, reason: "not_signed_in" });

      // One live call per user.
      const existing = await SupportCall.findOne({ userId, status: { $in: ["ringing", "active"] } });
      if (existing) {
        if (existing.status === "ringing" && existing.expiresAt > new Date()) return reply({ ok: true, callId: String(existing._id), alreadyRinging: true });
        await endCall(existing, "superseded", "system");
      }

      const isDonor = !!(await Donor.exists({ userId }));
      const now = new Date();
      const agents = await availableAgents();
      const call = await SupportCall.create({
        userId, userName: user.name, userRole: isDonor ? "donor" : "seeker",
        startedAt: now, expiresAt: new Date(now.getTime() + RING_MS), userSocketId: socket.id,
      });

      if (agents.length === 0) {
        // Nobody can pick up: log it as a missed call so the team sees it and can call back.
        await endCall(call, "no_agents", "system");
        emitAdmins("support_call:missed", { ...publicCall(call), status: "missed", reason: "no_agents" });
        return reply({ ok: false, reason: "no_agents", message: "No support agent is available right now. Please try again shortly or send us a message." });
      }

      const payload = publicCall(call);
      agents.forEach((s) => s.emit("support_call:incoming", payload));
      emitAdmins("support_call:updated", payload);
      reply({ ok: true, callId: String(call._id), agentsAvailable: agents.length, ringSeconds: RING_MS / 1000 });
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

  // ---------------------------------------------------------------- agent side
  socket.on("support_call:set_available", ({ available } = {}) => {
    if (socket.data && socket.data.canTakeCalls) socket.data.available = available !== false;
  });

  socket.on("support_call:accept", async ({ callId } = {}, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    try {
      if (!socket.data || !socket.data.adminId || !socket.data.canTakeCalls) return reply({ ok: false, reason: "forbidden" });
      const call = await SupportCall.findOneAndUpdate(
        { _id: callId, status: "ringing", expiresAt: { $gt: new Date() } },
        { $set: { status: "active", answeredAt: new Date(), agentId: socket.data.adminId, agentName: socket.data.adminName || "Support", agentSocketId: socket.id } },
        { new: true }
      );
      if (!call) return reply({ ok: false, reason: "taken", message: "Someone else already answered, or the caller hung up." });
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
      // Caller dropped while still ringing -> cancel. A live call survives a signalling blip (media is P2P).
      if (socket.userId) {
        const ringing = await SupportCall.findOne({ userId: socket.userId, status: "ringing", userSocketId: socket.id });
        if (ringing) await endCall(ringing, "caller_cancelled", "user");
      }
      // Agent closed the tab mid-call -> end it so the caller isn't left hanging.
      if (socket.data && socket.data.adminId) {
        const live = await SupportCall.find({ status: "active", agentSocketId: socket.id });
        for (const c of live) await endCall(c, "agent_disconnected", "system");
      }
    } catch (err) { console.error("[support_call] disconnect cleanup failed:", err.message); }
  });
}

// Marks unanswered calls "missed" once their ring window is over.
function startSweeper(io) {
  ioRef = io;
  setInterval(async () => {
    try {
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
  }, 10 * 1000).unref();
}

module.exports = { register, endForUser, startSweeper, agentsOnline, availableAgents, publicCall };
