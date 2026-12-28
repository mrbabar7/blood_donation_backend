const { localize } = require("../../utils/localizedMessages");

// One reply for a missing, malformed, wrong, expired or used code and for an unknown
// address, so the answer says nothing about the account.
exports.refuseCode = (req, res, reason) =>
  reason === "ATTEMPTS_EXCEEDED"
    ? res.status(429).json({ success: false, code: "OTP_ATTEMPTS_EXCEEDED", message: localize(req, "tooManyCodeAttempts") })
    : res.status(400).json({ success: false, code: "OTP_INVALID", message: localize(req, "incorrectOrExpiredCode") });
