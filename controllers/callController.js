// REST side of in-app calls. The app, and the notification buttons while the app is closed,
// change a call only through these routes; the state itself is in services/callStateService.js.
const calls = require("../services/callLifecycleService");
const callState = require("../services/callStateService");
const callHistory = require("../services/callHistory");
const callDevices = require("../services/callDevices");
const { CALL_PAGE, parseLimit, decodeCursor } = require("../utils/chatPagination");

const uid = (req) => String(req.user._id || req.user.id);
const OBJECT_ID = /^[a-f0-9]{24}$/i;
const CLIENT_KEY = /^[\w-]{8,64}$/;

const fail = (res, status, code, message, extra = {}) => res.status(status).json({ success: false, code, message, ...extra });
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error("[call] request failed:", err.message);
    fail(res, 500, "SERVER_ERROR", "Something went wrong. Please try again.");
  }
};
/** Routes about one call. The id is checked here, the person in every query. */
const onCall = (fn) => handle(async (req, res) => (OBJECT_ID.test(req.params.id) ? fn(req, res) : fail(res, 400, "INVALID_ID", "Invalid call id")));
const notFound = (res) => fail(res, 404, "CALL_NOT_FOUND", "Call not found");
const view = (req, call) => calls.describeFor(call, uid(req), req.sessionId || null);

const START_ERRORS = {
  BUSY: [409, "They are on another call."],
  IN_CALL: [409, "You are already in a call."],
  BLOCKED: [403, "You can't call this person."],
  ACCOUNT_DELETED: [403, "This account no longer exists."],
  NOT_AVAILABLE: [403, "Calls are closed for this request."],
  NOT_ALLOWED: [403, "You can't call this person."],
};

// POST /calls { requestId, toUserId, key } - `key` names one press of the call button, so
// sending it again is safe. `answered`: they were calling at the same moment and the two
// calls became one.
exports.startCall = handle(async (req, res) => {
  const receivedAt = Date.now();
  const { requestId, toUserId, key } = req.body || {};
  if (!OBJECT_ID.test(String(requestId)) || !OBJECT_ID.test(String(toUserId)) || !CLIENT_KEY.test(String(key))) {
    return fail(res, 400, "INVALID_REQUEST", "Invalid call request");
  }
  const r = await calls.start({ callerId: uid(req), sessionId: req.sessionId || null, requestId: String(requestId), toUserId: String(toUserId), clientKey: String(key), receivedAt });
  const call = r.call ? await view(req, r.call) : null;
  if (!r.ok) return fail(res, ...[START_ERRORS[r.code][0], r.code, START_ERRORS[r.code][1]], { call });
  res.status(201).json({ success: true, answered: !!r.answered, call });
});

// GET /calls/:id/state
exports.getState = onCall(async (req, res) => {
  const call = await callState.getCallForParticipant({ callId: req.params.id, userId: uid(req) });
  if (!call) return notFound(res);
  res.json({ success: true, call: await view(req, call) });
});

// POST /calls/:id/ringing - this device shows the call. Answers with the state, so one request
// both checks the call and confirms it. { after, since, via } are the phone's own timings, for the log.
const duration = (v) => (Number.isFinite(Number(v)) ? Math.min(600_000, Math.max(0, Math.round(Number(v)))) : 0);
exports.ringing = onCall(async (req, res) => {
  const b = req.body || {};
  const shown = b.after === undefined ? null : { after: duration(b.after), since: duration(b.since), via: b.via === "socket" ? "socket" : "push" };
  await calls.ringing({ callId: req.params.id, userId: uid(req), shown });
  return exports.getState(req, res);
});

// POST /calls/:id/accept - 409 when the call can't be answered any more, also when another
// device of the same person answered it. Repeating it from the same device succeeds.
exports.accept = onCall(async (req, res) => {
  const r = await calls.accept({ callId: req.params.id, userId: uid(req), sessionId: req.sessionId || null });
  if (!r.call) return notFound(res);
  const call = await view(req, r.call);
  if (r.changed || (r.call.status === "accepted" && !r.answeredElsewhere)) return res.json({ success: true, changed: r.changed, call });
  const code = r.answeredElsewhere ? "ANSWERED_ELSEWHERE" : "CALL_OVER";
  fail(res, 409, code, "This call can no longer be answered.", { call });
});

// POST /calls/:id/decline - rejecting a call that is already over succeeds and changes nothing.
exports.decline = onCall(async (req, res) => {
  const r = await calls.decline({ callId: req.params.id, userId: uid(req) });
  if (!r.call) return notFound(res);
  res.json({ success: true, changed: r.changed, call: await view(req, r.call) });
});

// POST /calls/:id/end
exports.end = onCall(async (req, res) => {
  const r = await calls.end({ callId: req.params.id, userId: uid(req), sessionId: req.sessionId || null });
  if (!r.call) return notFound(res);
  if (r.reason === "other_device") return fail(res, 409, "OTHER_DEVICE", "This call is on another device.");
  res.json({ success: true, changed: r.changed, call: await view(req, r.call) });
});

// POST /calls/:id/connected - audio is flowing; the duration counts from the first report.
exports.connected = onCall(async (req, res) => {
  await calls.connected({ callId: req.params.id, userId: uid(req), sessionId: req.sessionId || null });
  return exports.getState(req, res);
});

// POST /calls/device { fcmToken?, voipToken?, platform, hasKey } - this phone can ring. `key`
// is returned once; the notification buttons use it while the app is closed.
exports.registerDevice = handle(async (req, res) => {
  if (!req.sessionId) return fail(res, 409, "SIGN_IN_AGAIN", "Sign in again to receive calls on this phone.");
  const { fcmToken, voipToken, platform, hasKey } = req.body || {};
  const r = await callDevices.register({ sessionId: req.sessionId, fcmToken, voipToken, platform, hasKey: hasKey === true });
  if (!r) return fail(res, 409, "SIGN_IN_AGAIN", "Sign in again to receive calls on this phone.");
  res.set("Cache-Control", "no-store");
  res.json({ success: true, sessionId: req.sessionId, key: r.key });
});

// GET /calls/missed - the missed calls not seen yet
exports.getMissed = handle(async (req, res) => {
  res.json({ success: true, digest: await calls.missedDigest(uid(req)) });
});

// POST /calls/missed/seen { before? } - `before` (ms) is the time of the digest on screen, so a
// call missed after it still counts.
exports.missedSeen = handle(async (req, res) => {
  const before = Number(req.body && req.body.before);
  const seen = await calls.missedSeen({ userId: uid(req), before: new Date(before > 0 ? Math.min(before, Date.now()) : Date.now()) });
  res.json({ success: true, seen });
});

// GET /calls/history?limit=&cursor=&missed=1
exports.getHistory = handle(async (req, res) => {
  let cursor = null;
  if (req.query.cursor) {
    cursor = decodeCursor(String(req.query.cursor));
    if (!cursor) return fail(res, 400, "INVALID_CURSOR", "Invalid pagination cursor.");
  }
  const limit = parseLimit(req.query.limit, CALL_PAGE) || CALL_PAGE.fallback;
  res.json({ success: true, ...(await callHistory.page(uid(req), { limit, cursor, missed: req.query.missed === "1" })) });
});

// DELETE /calls/:id and DELETE /calls - from this person's own list only
exports.hideCall = onCall(async (req, res) => {
  if (!(await callHistory.hide(uid(req), req.params.id))) return notFound(res);
  res.json({ success: true });
});
exports.hideAll = handle(async (req, res) => {
  await callHistory.hideAll(uid(req));
  res.json({ success: true });
});

// GET /calls/ice-config - STUN/TURN servers for THIS user's call. TURN credentials are
// time-limited and per user (services/iceConfigService.js); never cached by clients/proxies.
exports.getIceConfig = handle(async (req, res) => {
  const { buildIceConfig } = require("../services/iceConfigService");
  const cfg = buildIceConfig({ userId: uid(req) });
  res.set("Cache-Control", "no-store");
  res.json({ success: true, iceServers: cfg.iceServers, ttlSec: cfg.ttlSec });
});

// Cron entry point for hosts without a long-running process, protected by CRON_SECRET.
exports.tick = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const given = (req.headers.authorization || "").replace(/^Bearer\s+/i, "") || req.query.secret;
  if (!secret || given !== secret) return res.status(401).json({ success: false, message: "Unauthorized" });
  res.json({ success: true, expired: await calls.sweepOnce() });
};
