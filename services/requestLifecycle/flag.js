// Server switch for the new Request Lifecycle engine: REQUEST_LIFECYCLE_V2.
// OFF by default. It is ON only when
//   - the environment variable REQUEST_LIFECYCLE_V2 is "on", or
//   - the FeatureFlag document with key REQUEST_LIFECYCLE_V2 has status "ga".
// REQUEST_LIFECYCLE_V2=off forces it OFF whatever the flag document says.
// A missing flag document, a lookup error, or any other status means OFF: unlike
// the app's general feature flags, this switch never fails open (blocker TB-5).
//
// The switch decides which engine creates NEW requests. A request already made with
// the new engine always runs to its end: its seeker and donor can open it and act on
// it, and the worker keeps its deadlines, after the switch goes off
// (existingRequests.js). A server where the switch was never on has no such request,
// so there every endpoint answers 404 and the worker does nothing.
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

const refuseOff = (res) => res.status(404).json({ success: false, code: "LIFECYCLE_V2_OFF", message: "Not available." });

// Express guard for creating a new request with the new engine: 404 while it is off.
async function requireLifecycleV2(req, res, next) {
  if (await defaultFlag.isEnabled()) return next();
  return refuseOff(res);
}

// Express guard for everything else: also open, while the switch is off, to a user who
// is the seeker or the donor of a request made with the new engine.
function createLifecycleAccess({ isEnabled = defaultFlag.isEnabled, hasRequests } = {}) {
  const has = hasRequests || ((userId) => require("./existingRequests").userHasLifecycleRequests(userId));
  return async function requireLifecycleAccess(req, res, next) {
    try {
      if (await isEnabled()) return next();
      const userId = req.user && (req.user.id || req.user._id);
      if (userId && (await has(userId))) return next();
    } catch (err) {
      return next(err); // a failed lookup is an error, not "no such request"
    }
    return refuseOff(res);
  };
}

module.exports = {
  FLAG_KEY,
  createLifecycleFlag,
  isLifecycleV2Enabled: defaultFlag.isEnabled,
  clearLifecycleFlagCache: defaultFlag.clearCache,
  requireLifecycleV2,
  createLifecycleAccess,
  requireLifecycleAccess: createLifecycleAccess(),
};
