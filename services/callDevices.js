// The signed-in devices of a person, for calls and chat notifications, and the key each one
// uses while the app itself is not running: to answer or reject a call, and to ask which chat
// notifications it should show.
//
// Both live on the login session: signing out, a password change, a ban or deleting the
// account ends them together with it. The key only opens the few routes that use
// `callKeyOrLogin`, and every action is still checked as for a normal login.
const Session = require("../models/sessionModel");
const User = require("../models/userMode");
const { hashSecret, newOpaqueSecret, formatRefreshToken, parseRefreshToken, safeEqualHex } = require("../utils/refreshTokenLogic");
const { protect } = require("../middlewares/authMiddleware");

const FIELDS = "callFcmToken callVoipToken callPlatform";
const TOKEN = /^[\w:.-]{8,4096}$/;
const clean = (v) => (typeof v === "string" && TOKEN.test(v) ? v : null);

/**
 * Registers this device for calls. A phone that changed accounts stops ringing for the
 * previous one. Returns a new key unless the device says it holds one for this session.
 */
async function register({ sessionId, fcmToken, voipToken, platform, hasKey }) {
  const set = { callPlatform: platform === "ios" ? "ios" : "android" };
  for (const [field, token] of [["callFcmToken", clean(fcmToken)], ["callVoipToken", clean(voipToken)]]) {
    if (!token) continue;
    set[field] = token;
    await Session.updateMany({ [field]: token, _id: { $ne: sessionId } }, { $unset: { [field]: "" } });
  }
  let key = null;
  const current = await Session.findById(sessionId).select("callKeyHash").lean();
  if (!current) return null;
  if (!hasKey || !current.callKeyHash) {
    const secret = newOpaqueSecret();
    set.callKeyHash = hashSecret(secret);
    key = formatRefreshToken(sessionId, secret);
  }
  await Session.updateOne({ _id: sessionId, revokedAt: null }, { $set: set });
  return { key };
}

/** Devices to push to. `closedAccount`: also those signed out by deleting the account just now. */
async function devicesOf(userId, { closedAccount = false } = {}) {
  const rows = await Session.find({
    userId,
    expiresAt: { $gt: new Date() },
    $and: [
      { $or: [{ revokedAt: null }, ...(closedAccount ? [{ revokedReason: "account_closed" }] : [])] },
      { $or: [{ callFcmToken: { $type: "string" } }, { callVoipToken: { $type: "string" } }] },
    ],
  }).select(FIELDS).lean();
  return rows.map((s) => ({ sessionId: String(s._id), fcmToken: s.callFcmToken || null, voipToken: s.callVoipToken || null, platform: s.callPlatform }));
}

const forgetToken = (field, token) => Session.updateMany({ [field]: token }, { $unset: { [field]: "" } });

/** Accepts the device's call key, or the normal login when there is none. */
async function callKeyOrLogin(req, res, next) {
  const given = req.headers["x-call-key"];
  if (!given) return protect(req, res, next);
  try {
    const parsed = parseRefreshToken(String(given));
    const session = parsed && (await Session.findById(parsed.sid).select("userId expiresAt revokedAt callKeyHash").lean());
    const valid = session && !session.revokedAt && session.expiresAt > new Date() && safeEqualHex(hashSecret(parsed.secret), session.callKeyHash || "");
    const user = valid ? await User.findById(session.userId) : null;
    if (!user || user.isBanned) return res.status(401).json({ success: false, code: "CALL_KEY_INVALID", message: "Sign in again" });
    req.user = user;
    req.sessionId = String(session._id);
    next();
  } catch (err) {
    console.error("[call] key check failed:", err.message);
    res.status(503).json({ success: false, code: "TRY_AGAIN", message: "Try again" });
  }
}

module.exports = { register, devicesOf, forgetToken, callKeyOrLogin };
