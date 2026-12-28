// ============================================================================
// The state of a call between two users. The backend is the only authority.
//
//   ringing ──accept──▶ accepted ──end──▶ completed (audio connected) | failed (it never did)
//      │──decline────▶ rejected
//      │──cancel─────▶ missed   (the caller hung up or disappeared)
//      └──expire─────▶ missed   (nobody answered within the ring window)
//   busy: recorded at once when the other person is already in a call.
//
// Every transition is ONE atomic update whose filter names the state it starts from, so
// repeated, late and simultaneous requests, several servers and restarts all end in exactly
// one winner; everybody else gets { changed: false } and the state as it is.
// Pushes, sockets and notification buttons are only signals: whatever they say is decided here.
// ============================================================================
const Call = require("../models/callModel");

const RING_WINDOW_MS = Number(process.env.CALL_RING_WINDOW_MS) || 45_000;
// How long an answered call may take to get audio through.
const CONNECT_WINDOW_MS = Number(process.env.CALL_CONNECT_WINDOW_MS) || 45_000;
const BATCH = 50;

const str = (v) => (v == null ? "" : String(v));
const LIVE = ["ringing", "accepted"];

const remainingMs = (call, now = new Date()) =>
  call && call.expiresAt ? Math.max(0, new Date(call.expiresAt).getTime() - new Date(now).getTime()) : 0;
const isRinging = (call, now = new Date()) => !!call && call.status === "ringing" && remainingMs(call, now) > 0;
const isLive = (call) => !!call && LIVE.includes(call.status);

/** Moves a call out of `from`, once. Ending a call also frees both people for the next one. */
const move = (filter, set) =>
  Call.findOneAndUpdate(
    filter,
    LIVE.includes(set.status) ? { $set: set } : { $set: set, $unset: { liveUsers: "" } },
    { new: true },
  );

const missed = (now, endReason) => ({
  status: "missed",
  endedAt: now,
  endReason,
  ...(endReason === "superseded" ? {} : { missedUnseen: true }),
});

/**
 * Starts a call, or says why it can't start.
 *  { ok: true, call, ended }      a new call is ringing. `ended`: earlier calls of the caller that this closed
 *  { ok: true, call, repeated }   this press already started that call
 *  { ok: true, call, answered }   the other person was calling at this very moment: their call is answered
 *  { ok: false, reason: "busy", call }   recorded as a busy call
 *  { ok: false, reason: "in_call" }      the caller is in a call, on this or another device
 */
async function startCall({ requestId, callerId, calleeId, sessionId = null, clientKey, calleeBusy = false, now = new Date() }) {
  const ended = [];
  const base = {
    requestId, callerId, calleeId, startedAt: now,
    ...(sessionId ? { callerSessionId: str(sessionId) } : {}),
    ...(clientKey ? { clientKey } : {}),
  };
  const busy = async () => {
    try {
      const call = await Call.create({ ...base, status: "busy", endedAt: now, endReason: "busy", missedUnseen: true });
      return { ok: false, reason: "busy", call, ended };
    } catch (err) {
      if (err.code !== 11000) throw err;
      return { ok: false, reason: "busy", call: await Call.findOne({ callerId, clientKey }), repeated: true, ended };
    }
  };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (clientKey) {
      const same = await Call.findOne({ callerId, clientKey });
      if (same) return same.status === "busy" ? { ok: false, reason: "busy", call: same, repeated: true, ended } : { ok: true, call: same, repeated: true, ended };
    }
    if (!calleeBusy) {
      try {
        const call = await Call.create({
          ...base, status: "ringing", expiresAt: new Date(now.getTime() + RING_WINDOW_MS), liveUsers: [callerId, calleeId],
        });
        return { ok: true, call, ended };
      } catch (err) {
        if (err.code !== 11000) throw err;
      }
    }
    // Somebody is in another call. Clear away what is over, then look again.
    const mine = await Call.findOne({ liveUsers: callerId });
    const theirs = await Call.findOne({ liveUsers: calleeId });
    let cleared = false;
    for (const c of [mine, theirs]) {
      if (c && c.status === "ringing" && remainingMs(c, now) === 0) {
        const e = await expireCall(c._id, now);
        if (e) ended.push(e);
        cleared = true;
      }
    }
    if (cleared) continue;
    if (mine) {
      const outgoing = str(mine.callerId) === str(callerId);
      if (!outgoing && mine.status === "ringing" && str(mine.callerId) === str(calleeId)) {
        const r = await acceptCall({ callId: mine._id, calleeId: callerId, sessionId, now });
        if (r.changed) return { ok: true, call: r.call, answered: true, ended };
        continue;
      }
      if (mine.status === "ringing" && !outgoing) return { ok: false, reason: "in_call", ended };
      const mySession = outgoing ? mine.callerSessionId : mine.calleeSessionId;
      if (sessionId && mySession && mySession !== str(sessionId)) return { ok: false, reason: "in_call", ended };
      // This device starts a new call, so its earlier one is over (the app was closed during it).
      const again = mine.status === "ringing" && str(mine.calleeId) === str(calleeId);
      const r = await endCall({ callId: mine._id, userId: callerId, reason: again ? "superseded" : undefined, now });
      if (r.changed) ended.push(r.call);
      continue;
    }
    if (theirs || calleeBusy) return busy();
  }
  return { ok: false, reason: "in_call", ended };
}

/** Why a request that changed nothing did not, for the message on screen. */
async function unchanged(callId, userId, side = null) {
  const call = await Call.findById(callId);
  const mine = call && (str(call.calleeId) === str(userId) || (side !== "callee" && str(call.callerId) === str(userId)));
  if (!mine) return { changed: false, call: null, reason: "not_found" };
  return { changed: false, call, reason: call.status === "ringing" ? "expired" : call.status };
}

/** `answeredElsewhere` in the result: another device of the same person took the call. */
async function acceptCall({ callId, calleeId, sessionId = null, now = new Date() }) {
  const call = await move(
    { _id: callId, calleeId, status: "ringing", expiresAt: { $gt: now } },
    { status: "accepted", answeredAt: now, ...(sessionId ? { calleeSessionId: str(sessionId) } : {}) },
  );
  if (call) return { changed: true, call };
  const r = await unchanged(callId, calleeId, "callee");
  if (r.call && r.call.status === "accepted") r.answeredElsewhere = str(r.call.calleeSessionId) !== str(sessionId);
  return r;
}

async function declineCall({ callId, calleeId, now = new Date() }) {
  const call = await move(
    { _id: callId, calleeId, status: "ringing", expiresAt: { $gt: now } },
    { status: "rejected", endedAt: now, endReason: "declined" },
  );
  return call ? { changed: true, call } : unchanged(callId, calleeId, "callee");
}

/** A device of the callee is ringing. Only the first one counts. */
const markRinging = ({ callId, calleeId, now = new Date() }) =>
  Call.findOneAndUpdate(
    { _id: callId, calleeId, status: "ringing", expiresAt: { $gt: now }, ringingAt: { $exists: false } },
    { $set: { ringingAt: now } },
    { new: true },
  );

const isSessionOf = (call, userId, sessionId) => {
  const own = str(call.callerId) === str(userId) ? call.callerSessionId : str(call.calleeId) === str(userId) ? call.calleeSessionId : null;
  return own === null ? false : !own || own === str(sessionId);
};

/** Audio is flowing. Either side reports it; the first report counts. */
async function markConnected({ callId, userId, sessionId = null, now = new Date() }) {
  const call = await Call.findById(callId);
  if (!call || call.status !== "accepted" || !isSessionOf(call, userId, sessionId)) return null;
  return Call.findOneAndUpdate(
    { _id: callId, status: "accepted", connectedAt: { $exists: false } },
    { $set: { connectedAt: now } },
    { new: true },
  );
}

/**
 * One side ends the call. Ringing: the caller cancels, the callee declines. Accepted:
 * completed with its duration, or failed when audio never got through. A device that is not
 * the one in the call can't end it (`reason: "other_device"`); without `sessionId` (the
 * server itself) there is no such check.
 */
async function endCall({ callId, userId, sessionId, reason, now = new Date() }) {
  const call = await Call.findOne({ _id: callId, $or: [{ callerId: userId }, { calleeId: userId }] });
  if (!call) return { changed: false, call: null, reason: "not_found" };
  const byCallee = str(call.calleeId) === str(userId);
  if (sessionId !== undefined && isLive(call) && !(byCallee && call.status === "ringing") && !isSessionOf(call, userId, sessionId)) {
    return { changed: false, call, reason: "other_device" };
  }
  if (call.status === "ringing") {
    const set = byCallee ? { status: "rejected", endedAt: now, endReason: "declined" } : missed(now, reason || "caller_cancelled");
    const done = await move({ _id: callId, status: "ringing" }, set);
    if (done) return { changed: true, call: done };
  }
  const done = await finishAccepted(callId, reason, now);
  return done ? { changed: true, call: done } : unchanged(callId, userId);
}

async function finishAccepted(callId, reason, now = new Date()) {
  for (let i = 0; i < 2; i += 1) {
    const call = await Call.findOne({ _id: callId, status: "accepted" });
    if (!call) return null;
    const at = call.connectedAt;
    const done = await move(
      { _id: callId, status: "accepted", connectedAt: at || { $exists: false } },
      at
        ? { status: "completed", endedAt: now, endReason: reason || "ended", durationSeconds: Math.max(0, Math.round((now - at) / 1000)) }
        : { status: "failed", endedAt: now, endReason: reason || "not_connected" },
    );
    if (done) return done;
  }
  return null;
}

const expireCall = (callId, now = new Date()) =>
  move({ _id: callId, status: "ringing", expiresAt: { $lte: now } }, missed(now, "expired"));

/** Ends everything whose time is over. Returns the calls this server ended. */
async function endOverdue(now = new Date()) {
  const ended = [];
  const ringing = await Call.find({ status: "ringing", expiresAt: { $lte: now } }).select("_id").limit(BATCH).lean();
  for (const c of ringing) {
    const e = await expireCall(c._id, now);
    if (e) ended.push(e);
  }
  const silent = await Call.find({
    liveUsers: { $exists: true }, status: "accepted", connectedAt: { $exists: false },
    answeredAt: { $lte: new Date(now.getTime() - CONNECT_WINDOW_MS) },
  }).select("_id").limit(BATCH).lean();
  for (const c of silent) {
    const e = await finishAccepted(c._id, undefined, now);
    if (e) ended.push(e);
  }
  return ended;
}

const liveCalls = () => Call.find({ liveUsers: { $exists: true } }).limit(500);

const findRingingForCallee = ({ calleeId, now = new Date() }) =>
  Call.findOne({ liveUsers: calleeId, calleeId, status: "ringing", expiresAt: { $gt: now } });

const getCallForParticipant = ({ callId, userId }) =>
  Call.findOne({ _id: callId, $or: [{ callerId: userId }, { calleeId: userId }] });

/** Missed calls the person has not seen, newest first. */
const unseenMissed = (calleeId, limit = 500) =>
  Call.find({ calleeId, missedUnseen: true, deletedFor: { $ne: calleeId } }).sort({ endedAt: -1 }).select("callerId endedAt").limit(limit).lean();

const markMissedSeen = async (calleeId, before = new Date()) =>
  (await Call.updateMany({ calleeId, missedUnseen: true, endedAt: { $lte: before } }, { $unset: { missedUnseen: "" } })).modifiedCount;

module.exports = {
  RING_WINDOW_MS, CONNECT_WINDOW_MS,
  remainingMs, isRinging, isLive, isSessionOf,
  startCall, acceptCall, declineCall, markRinging, markConnected, endCall, finishAccepted,
  expireCall, endOverdue, liveCalls, findRingingForCallee, getCallForParticipant, unseenMissed, markMissedSeen,
};
