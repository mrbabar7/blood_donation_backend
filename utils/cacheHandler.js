// Wraps a read-only Express handler so identical requests share ONE execution for `ttlMs` (single-flight + TTL).
// For admin endpoints whose answer is the same for every admin and that are expensive (aggregations over big
// collections): 20 admins opening the page together cost one run, not twenty.
//
//   router.get("/analytics", requirePermission(...), cacheHandler(() => "admin:analytics", 60000, getAnalytics));
//
// Only 2xx answers are kept; errors are never cached. Never use it for handlers that depend on req.admin or write.
const { cached, invalidate } = require("./ttlCache");

function cacheHandler(keyFn, ttlMs, handler) {
  return async function cachedHandler(req, res, next) {
    const key = keyFn(req);
    try {
      const out = await cached(key, ttlMs, () => new Promise((resolve, reject) => {
        const capture = {
          statusCode: 200,
          status(code) { this.statusCode = code; return this; },
          json(body) { resolve({ status: this.statusCode, body }); return this; },
          set() { return this; }, setHeader() { return this; },
        };
        Promise.resolve(handler(req, capture, next)).catch(reject);
      }));
      if (out.status < 200 || out.status > 299) invalidate(key); // don't keep failures around
      res.status(out.status).json(out.body);
    } catch (err) {
      invalidate(key);
      res.status(500).json({ success: false, message: err && err.message ? err.message : "Server error" });
    }
  };
}

module.exports = { cacheHandler };
