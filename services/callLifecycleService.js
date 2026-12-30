// What happens around a change in the state of a call: both apps are told, phones ring or
// stop ringing, the history updates and missed calls are counted. The decisions themselves
// are in callStateService.js; every function here reacts only to a change that really
// happened, so repeated triggers never do anything twice.
//
// Sent to the app over its socket:
//   call:incoming  { call }   someone is calling (also replayed on connect while it rings)
//   call:state     { call }   the call changed: ringing, accepted, connected or over
//   call:missed    { digest } the missed calls not seen yet
const callState = require("./callStateService");
const callPush = require("./callPushService");
const devices = require("./callDevices");
const callAuth = require("./callAuthService");
const callHistory = require("./callHistory");
const callSignalling = require("./callSignalling");
const { callPushAllowed } = require("../utils/notificationPrefs");
const User = require("../models/userMode");

const sockets = () => require("./socketService");
const str = (v) => (v == null ? "" : String(v));
const quietly = (what, p) => Promise.resolve(p).catch((err) => console.error(`[call] ${what}:`, err.message));
const ms = (d) => (d ? new Date(d).getTime() : null);

/** The call as one of its two people may see it. `mine`: it is on the device that asks. */
function describe(call, userId, users, sessionId) {
  const outgoing = str(call.callerId) === str(userId);
  const peerId = str(outgoing ? call.calleeId : call.callerId);
  const peer = users.get(peerId);
  const now = Date.now();
  return {
    callId: str(call._id),
    requestId: str(call.requestId),
    role: outgoing ? "caller" : "callee",
    peer: { id: peerId, name: (peer && peer.name) || "", photo: (peer && peer.profilePicture) || "" },
    status: call.status,
    endReason: call.endReason || null,
    ringing: callState.isRinging(call, now),
    ringingAt: ms(call.ringingAt),
    expiresAt: ms(call.expiresAt),
    remainingMs: callState.isRinging(call, now) ? callState.remainingMs(call, now) : 0,
    connectedMs: call.connectedAt && call.status === "accepted" ? now - ms(call.connectedAt) : null,
    durationSeconds: call.durationSeconds || 0,
    ...(sessionId === undefined ? {} : { mine: callState.isLive(call) && callState.isSessionOf(call, userId, sessionId) }),
  };
}
const describeFor = async (call, userId, sessionId) => describe(call, userId, await callHistory.usersOf([call.callerId, call.calleeId]), sessionId);

async function tellBoth(call) {
  const users = await callHistory.usersOf([call.callerId, call.calleeId]);
  for (const id of [call.callerId, call.calleeId]) sockets().emitToUser(str(id), "call:state", { call: describe(call, id, users) });
}

const PUSH_FIELDS = "name profilePicture language notificationPrefs";
const person = (id) => User.findById(id).select(PUSH_FIELDS).lean();

// ---- starting -------------------------------------------------------------------------------

/** In a call with the support team, ringing or live. */
const inSupportCall = (userId) =>
  require("../models/supportCallModel").exists({ userId, $or: [{ status: "active" }, { status: "ringing", expiresAt: { $gt: new Date() } }] });

const REFUSED = { blocked: "BLOCKED", account_deleted: "ACCOUNT_DELETED", request_not_open: "NOT_AVAILABLE" };

/** Returns { ok, call, answered } or { ok: false, code, call? }. */
async function start({ callerId, sessionId, requestId, toUserId, clientKey, receivedAt = Date.now() }) {
  // Everything that needs no other answer is asked at the same time: the other phone waits for this
  const target = readTarget(callerId, toUserId);
  target.catch(() => {}); // a refused call never looks at it
  const [allowed, callerBusy, calleeBusy] = await Promise.all([
    callAuth.canInvite({ requestId, callerId, calleeId: toUserId }), inSupportCall(callerId), inSupportCall(toUserId),
  ]);
  if (!allowed.ok) return { ok: false, code: REFUSED[allowed.reason] || "NOT_ALLOWED" };
  if (callerBusy) return { ok: false, code: "IN_CALL" };
  const r = await callState.startCall({ requestId, callerId, calleeId: toUserId, sessionId, clientKey, calleeBusy: !!calleeBusy });
  for (const c of r.ended) quietly("closing an earlier call", onEnded(c));
  if (r.repeated) return r.ok ? { ok: true, call: r.call } : { ok: false, code: "BUSY", call: r.call };
  if (!r.ok) {
    if (r.call) quietly("busy call", onEnded(r.call));
    return { ok: false, code: r.reason === "busy" ? "BUSY" : "IN_CALL", call: r.call };
  }
  if (r.answered) await onAccepted(r.call, sessionId);
  else {
    quietly("history", callHistory.publish(r.call));
    quietly("ringing", ringCallee(r.call, target, receivedAt));
    expireOnTime(r.call);
  }
  return { ok: true, call: r.call, answered: !!r.answered };
}

const RING_AGAIN_MS = (process.env.CALL_RING_AGAIN_MS || "5000,12000").split(",").map(Number).filter((n) => n > 0);

/** Who calls, who is called and on which phones: all that ringing needs. */
async function readTarget(callerId, calleeId) {
  const [caller, callee, to] = await Promise.all([person(callerId), person(calleeId), devices.devicesOf(calleeId)]);
  return { caller, callee, to };
}

async function ringCallee(call, target, receivedAt) {
  const { caller, callee, to } = await target.catch(() => readTarget(call.callerId, call.calleeId));
  const users = new Map([caller, callee].filter(Boolean).map((u) => [str(u._id), u]));
  sockets().emitToUser(str(call.calleeId), "call:incoming", { call: describe(call, call.calleeId, users) });
  // "Incoming calls" is switched off: only an open app rings
  if (!callee || !callPushAllowed(callee)) return;
  const ring = (now, phones) => callPush.ring({ call: now, to: phones, callerName: caller && caller.name, callerPhoto: caller && caller.profilePicture, language: callee.language });
  const pushedAt = Date.now();
  const sent = await ring(call, to);
  console.log(`[call] ${call._id} timing: created ${ms(call.createdAt) - receivedAt} ms, push started ${pushedAt - receivedAt} ms, accepted by Google ${Date.now() - receivedAt} ms after the request, ${sent} of ${to.length} phones`);
  // A phone that has not said it is ringing gets the push again. The app shows one call once,
  // however many pushes arrive.
  for (const wait of RING_AGAIN_MS) {
    setTimeout(() => quietly("ringing again", (async () => {
      const [now, phones] = await Promise.all([callState.getCallForParticipant({ callId: call._id, userId: call.calleeId }), devices.devicesOf(call.calleeId)]);
      if (now && callState.isRinging(now) && !now.ringingAt) await ring(now, phones);
    })()), wait).unref();
  }
}

/** A connecting app is told about a call that is still ringing for it. */
async function replayIncoming(socket, userId) {
  const call = await callState.findRingingForCallee({ calleeId: userId });
  if (call) socket.emit("call:incoming", { call: await describeFor(call, userId) });
}

/**
 * A phone shows the call. `shown` is what it measured, in ms: `after` from receiving the push (or
 * the socket message) to showing it, and `since` from receiving it to this request.
 */
async function ringing({ callId, userId, shown = null }) {
  const now = Date.now();
  const call = await callState.markRinging({ callId, calleeId: userId });
  if (!call) return;
  if (shown) {
    const total = now - ms(call.startedAt);
    console.log(`[call] ${call._id} timing: reached the phone ${Math.max(0, total - shown.since)} ms after the call was created (${shown.via}), shown ${shown.after} ms later`);
  }
  await tellBoth(call);
}

// ---- answering and ending -------------------------------------------------------------------

/** The caller hears it at once; the other phones of the person who answered stop ringing. */
async function onAccepted(call, sessionId) {
  await tellBoth(call);
  quietly("history", callHistory.publish(call));
  quietly("other devices", callPush.cancel({ callId: call._id, userId: call.calleeId, reason: "answered", exceptSessionId: sessionId }));
}

async function accept({ callId, userId, sessionId }) {
  const r = await callState.acceptCall({ callId, calleeId: userId, sessionId });
  if (r.changed) await onAccepted(r.call, sessionId);
  return r;
}
async function decline({ callId, userId }) {
  const r = await callState.declineCall({ callId, calleeId: userId });
  if (r.changed) await onEnded(r.call);
  return r;
}
async function end({ callId, userId, sessionId, reason }) {
  const r = await callState.endCall({ callId, userId, sessionId, reason });
  if (r.changed) await onEnded(r.call);
  return r;
}
async function connected({ callId, userId, sessionId }) {
  const call = await callState.markConnected({ callId, userId, sessionId });
  if (call) await tellBoth(call);
  return call;
}

/** Any call that is over, however it ended. */
async function onEnded(call, { closedAccount = null } = {}) {
  callSignalling.close(call._id);
  await tellBoth(call);
  await callHistory.publish(call);
  if (call.status === "busy") return sendMissed(call.calleeId);
  // Phones may still be ringing. After an answer only a phone whose app is asleep needs it: it
  // hears nothing over the socket and would go on showing the call.
  for (const userId of call.answeredAt ? [call.callerId, call.calleeId] : [call.calleeId]) {
    if (call.answeredAt && (await sockets().isUserConnectedAsync(str(userId)))) continue;
    await callPush.cancel({ callId: call._id, userId, reason: call.status, closedAccount: str(userId) === str(closedAccount) });
  }
  if (call.missedUnseen) await sendMissed(call.calleeId);
}

// ---- missed calls ---------------------------------------------------------------------------

async function missedDigest(userId) {
  // Read before the query: a digest with a later time always knows at least as much.
  const at = Date.now();
  const calls = await callState.unseenMissed(userId);
  const users = await callHistory.usersOf(calls.map((c) => c.callerId));
  return callPush.digestOf(calls, (id) => (users.get(id) || {}).name, at);
}

/** Shows or updates the one missed calls notification on every device of this person. */
async function sendMissed(userId) {
  const digest = await missedDigest(userId);
  sockets().emitToUser(str(userId), "call:missed", { digest });
  const user = await person(userId);
  if (user && callPushAllowed(user)) await callPush.missedCalls({ userId, digest, language: user.language });
}

async function missedSeen({ userId, before }) {
  const seen = await callState.markMissedSeen(userId, before);
  if (seen) quietly("missed calls", sendMissed(userId));
  return seen;
}

// ---- time limits and lost phones --------------------------------------------------------------

const SWEEP_MS = Number(process.env.CALL_SWEEP_INTERVAL_MS) || 5_000;
// A phone in a call may lose its connection this long (audio often continues without it).
const LOST_MS = Number(process.env.CALL_LOST_MS) || 45_000;
// A caller whose app is gone while it rings.
const CALLER_LOST_MS = Number(process.env.CALL_CALLER_LOST_MS) || 15_000;
// After a restart every phone needs a moment to connect again.
const BOOT_GRACE_MS = Number(process.env.CALL_BOOT_GRACE_MS) || 60_000;

const missingSince = new Map(); // `${callId}:${side}` -> first time that side was not connected

const isHere = (userId, sessionId) =>
  sessionId ? sockets().isSessionConnectedAsync(sessionId) : sockets().isUserConnectedAsync(str(userId));

async function endLost(now) {
  const seen = new Set();
  for (const call of await callState.liveCalls()) {
    const sides = [["caller", call.callerId, call.callerSessionId]];
    if (call.status === "accepted") sides.push(["callee", call.calleeId, call.calleeSessionId]);
    for (const [side, userId, sessionId] of sides) {
      const key = `${call._id}:${side}`;
      if (await isHere(userId, sessionId)) continue;
      seen.add(key);
      if (!missingSince.has(key)) missingSince.set(key, now);
      if (now - missingSince.get(key) < (call.status === "ringing" ? CALLER_LOST_MS : LOST_MS)) continue;
      const r = call.status === "ringing"
        ? await callState.endCall({ callId: call._id, userId, reason: "caller_lost" })
        : { call: await callState.finishAccepted(call._id, "connection_lost") };
      if (r.call && !callState.isLive(r.call)) await onEnded(r.call);
      break;
    }
  }
  for (const key of missingSince.keys()) if (!seen.has(key)) missingSince.delete(key);
}

let bootedAt = 0;
let sweeping = false;
/** Ends calls whose time is over. Safe on several servers: each call is ended by one of them. */
async function sweepOnce() {
  if (sweeping) return 0;
  sweeping = true;
  try {
    const ended = await callState.endOverdue();
    for (const call of ended) await onEnded(call);
    if (bootedAt && Date.now() - bootedAt >= BOOT_GRACE_MS) await endLost(Date.now());
    return ended.length;
  } catch (err) {
    console.error("[call] sweep failed:", err.message);
    return 0;
  } finally {
    sweeping = false;
  }
}

// The exact moment, for a prompt "missed". The sweeper is what guarantees it.
function expireOnTime(call) {
  setTimeout(() => quietly("expiry", (async () => {
    const c = await callState.expireCall(call._id);
    if (c) await onEnded(c);
  })()), callState.remainingMs(call) + 100).unref();
}

let timer = null;
/** Called once at boot; its first run ends the calls that ran out while the server was down. */
function startCallExpirySweeper() {
  if (timer) return timer;
  bootedAt = Date.now();
  sweepOnce();
  timer = setInterval(sweepOnce, SWEEP_MS);
  timer.unref();
  return timer;
}

/** The account is being deleted: its calls end for the other person too. */
async function endForUser(userId) {
  const live = await require("../models/callModel").find({ $or: [{ callerId: userId }, { calleeId: userId }], status: { $in: ["ringing", "accepted"] } });
  const ended = [];
  for (const c of live) {
    const r = await callState.endCall({ callId: c._id, userId });
    if (!r.changed) continue;
    ended.push(r.call);
    await onEnded(r.call, { closedAccount: userId });
  }
  return ended;
}

module.exports = {
  describeFor, start, ringing, accept, decline, end, connected, replayIncoming, endForUser,
  missedDigest, missedSeen, inSupportCall, sweepOnce, startCallExpirySweeper,
};
