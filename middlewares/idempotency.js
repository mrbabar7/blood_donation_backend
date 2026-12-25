// Idempotency-Key for mutating request calls (Q-SYS-2, D-55 C).
// The first call with a key runs and its answer is stored; a repeat of the same
// key by the same user returns the stored answer and changes nothing. A repeat
// while the first call is still running gets 409 IN_PROGRESS. A key reused for a
// different route is refused (422). Keys expire after 48 hours.
const HEADER = "idempotency-key";
const KEY_RE = /^[A-Za-z0-9_\-:.]{8,128}$/;

function createIdempotency({ Store } = {}) {
  const store = () => Store || require("../models/idempotencyKeyModel");

  return async function idempotency(req, res, next) {
    const key = String(req.headers[HEADER] || "").trim();
    if (!KEY_RE.test(key)) {
      return res.status(400).json({ success: false, code: "IDEMPOTENCY_KEY_REQUIRED", message: "Idempotency-Key header is required." });
    }
    const userId = req.user && (req.user._id || req.user.id);
    const route = `${req.method} ${req.baseUrl || ""}${req.route ? req.route.path : req.path}:${JSON.stringify(req.params || {})}`;
    const S = store();
    let created = false;
    try {
      await S.create({ userId, key, route });
      created = true;
    } catch (err) {
      if (!err || err.code !== 11000) return next(err);
    }
    if (!created) {
      const prior = await S.findOne({ userId, key }).lean();
      if (!prior) return res.status(409).json({ success: false, code: "IN_PROGRESS", message: "Please try again." });
      if (prior.route !== route) {
        return res.status(422).json({ success: false, code: "IDEMPOTENCY_KEY_REUSED", message: "This key was used for another action." });
      }
      if (prior.state !== "done") return res.status(409).json({ success: false, code: "IN_PROGRESS", message: "Still working on it." });
      res.set("Idempotent-Replay", "true");
      return res.status(prior.statusCode).json(prior.body);
    }
    // Capture the answer once it is sent.
    const send = res.json.bind(res);
    res.json = (body) => {
      const statusCode = res.statusCode || 200;
      // A 5xx or a 429 (try later) is not stored: the client may retry with the same key.
      const save =
        statusCode >= 500 || statusCode === 429
          ? S.deleteOne({ userId, key })
          : S.updateOne({ userId, key }, { $set: { state: "done", statusCode, body } });
      Promise.resolve(save).catch(() => {});
      return send(body);
    };
    return next();
  };
}

module.exports = { createIdempotency, idempotency: createIdempotency(), IDEMPOTENCY_HEADER: HEADER };
