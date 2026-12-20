// Server switch for the new Request Lifecycle engine: REQUEST_LIFECYCLE_V2.
// OFF by default. It is ON only when
//   - the environment variable REQUEST_LIFECYCLE_V2 is "on", or
//   - the FeatureFlag document with key REQUEST_LIFECYCLE_V2 has status "ga".
// REQUEST_LIFECYCLE_V2=off forces it OFF whatever the flag document says.
// A missing flag document, a lookup error, or any other status means OFF: unlike
// the app's general feature flags, this switch never fails open (blocker TB-5).
const FLAG_KEY = "REQUEST_LIFECYCLE_V2";
const CACHE_MS = 30 * 1000;

function createLifecycleFlag({ loadFlag, env = process.env, cacheMs = CACHE_MS, clock = () => Date.now() } = {}) {
  let cached = null;
  let cachedAt = 0;
  const load =
    loadFlag ||
    (async () => require("../../models/featureFlagModel").findOne({ key: FLAG_KEY }).select("status").lean());

  async function isEnabled() {
    const forced = String(env.REQUEST_LIFECYCLE_V2 || "").trim().toLowerCase();
    if (forced === "off") return false;
    if (forced === "on") return true;
    if (cached !== null && clock() - cachedAt < cacheMs) return cached;
    let on = false;
    try {
      const doc = await load();
      on = !!doc && doc.status === "ga";
    } catch (_) {
      on = false;
    }
    cached = on;
    cachedAt = clock();
    return on;
  }
  const clearCache = () => {
    cached = null;
    cachedAt = 0;
  };
  return { isEnabled, clearCache };
}

const defaultFlag = createLifecycleFlag();

// Express guard for every new-engine endpoint: 404 while the engine is off, so
// nothing about it is reachable before the owner switches it on.
async function requireLifecycleV2(req, res, next) {
  if (await defaultFlag.isEnabled()) return next();
  return res.status(404).json({ success: false, code: "LIFECYCLE_V2_OFF", message: "Not available." });
}

module.exports = {
  FLAG_KEY,
  createLifecycleFlag,
  isLifecycleV2Enabled: defaultFlag.isEnabled,
  clearLifecycleFlagCache: defaultFlag.clearCache,
  requireLifecycleV2,
};
