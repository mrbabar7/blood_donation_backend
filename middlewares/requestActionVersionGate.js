// Minimum supported app version for blood-request ACTIONS (owner decision D-5).
//
// The redesigned Request Lifecycle changes statuses and actions that older app builds
// do not understand. This gate lets the operator stop unsupported builds from
// performing request actions (sending, accepting, cancelling, completing, hiding…)
// while still letting them open and read their requests, and tells them clearly to
// update.
//
//  - The minimum is `PlatformSettings.minRequestActionVersion` (Admin -> App Control),
//    or the MIN_REQUEST_ACTION_VERSION env var, which wins when set. Empty = off, so
//    nothing changes until an operator sets a version.
//  - The app sends X-App-Version (e.g. "1.0.0") and X-App-Platform ("android" |
//    "ios"). A build that sends no version header predates this mechanism and is
//    treated as older than any minimum.
//  - Refusal: HTTP 426 { code: "UPDATE_REQUIRED", message, minVersion, updateUrl }.
//    Builds that predate the dedicated update screen still show `message`, because
//    every request screen already displays the server's error message.

const APP_VERSION_HEADER = "x-app-version";
const APP_PLATFORM_HEADER = "x-app-platform";
const VERSION_RE = /^\d{1,4}(\.\d{1,4}){0,3}$/;
const CACHE_MS = 30 * 1000;

const parseVersion = (v) => {
  const s = String(v == null ? "" : v).trim();
  if (!VERSION_RE.test(s)) return null;
  const parts = s.split(".").map((n) => Number(n));
  while (parts.length < 4) parts.push(0);
  return parts;
};

/** -1 if a < b, 0 if equal, 1 if a > b. Both must be parsed versions. */
const compareVersions = (a, b) => {
  for (let i = 0; i < 4; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
};

const platformOf = (headers = {}) => {
  const p = String(headers[APP_PLATFORM_HEADER] || "").trim().toLowerCase();
  if (p === "android" || p === "ios") return p;
  const ua = String(headers["user-agent"] || "");
  if (/okhttp|android/i.test(ua)) return "android";
  if (/darwin|cfnetwork|iphone|ipad|ios/i.test(ua)) return "ios";
  return "unknown";
};

const updateUrlFor = (platform, settings = {}) =>
  platform === "android" ? settings.playStoreUrl || "" : platform === "ios" ? settings.appStoreUrl || "" : "";

const MESSAGE =
  "Please update the app to continue. This version can no longer send or respond to blood requests. Your requests are safe and you can still view them.";

const RETIRED_MESSAGE =
  "Please update the app to continue. Blood requests have moved to a new version of the app. Your earlier requests are safe and are shown there.";

/**
 * Pure decision, unit-tested: is this client allowed to perform request actions?
 * @returns {{ allowed: true } | { allowed: false, body: object }}
 */
const evaluate = ({ headers = {}, minVersion = "", settings = {} }) => {
  const min = parseVersion(minVersion);
  if (!min) return { allowed: true }; // not configured (or invalid): no restriction
  const client = parseVersion(headers[APP_VERSION_HEADER]);
  if (client && compareVersions(client, min) >= 0) return { allowed: true };
  const platform = platformOf(headers);
  return {
    allowed: false,
    body: {
      success: false,
      code: "UPDATE_REQUIRED",
      message: MESSAGE,
      minVersion: String(minVersion).trim(),
      currentVersion: client ? String(headers[APP_VERSION_HEADER]).trim() : null,
      platform,
      updateUrl: updateUrlFor(platform, settings),
    },
  };
};

const defaultLoadSettings = async () => {
  const PlatformSettings = require("../models/platformSettingsModel");
  return (await PlatformSettings.findOne().select("minRequestActionVersion appStoreUrl playStoreUrl").lean()) || {};
};

/**
 * Builds the middleware. `loadSettings` and `env` are injectable for tests; the
 * exported `requireSupportedAppVersion` uses the platform settings in MongoDB.
 */
const createGate = ({ loadSettings = defaultLoadSettings, env = process.env, cacheMs = CACHE_MS } = {}) => {
  let cache = { at: 0, value: null };
  const clear = () => {
    cache = { at: 0, value: null };
  };
  const loadPolicy = async () => {
    const now = Date.now();
    if (cache.value && now - cache.at < cacheMs) return cache.value;
    let settings = {};
    try {
      settings = (await loadSettings()) || {};
    } catch (err) {
      console.error("[versionGate] settings lookup failed:", err.message);
      if (cache.value) return cache.value; // keep the last known policy on a DB hiccup
    }
    const fromEnv = String(env.MIN_REQUEST_ACTION_VERSION || "").trim();
    const value = { minVersion: fromEnv || settings.minRequestActionVersion || "", settings };
    cache = { at: now, value };
    return value;
  };
  const middleware = async (req, res, next) => {
    let verdict;
    try {
      const { minVersion, settings } = await loadPolicy();
      verdict = evaluate({ headers: req.headers, minVersion, settings });
    } catch (err) {
      console.error("[versionGate] failed:", err.message);
      return next(); // never block users because of a gate fault
    }
    if (verdict.allowed) return next();
    return res.status(426).json(verdict.body);
  };
  /**
   * Endpoints of the previous request flow. Only app builds from before the Request
   * Lifecycle still call them; they get the same answer as an unsupported version, so
   * the app shows its update screen instead of a broken list or button.
   */
  const retired = async (req, res) => {
    const { settings } = await loadPolicy();
    const platform = platformOf(req.headers);
    return res.status(426).json({
      success: false,
      code: "UPDATE_REQUIRED",
      message: RETIRED_MESSAGE,
      platform,
      updateUrl: updateUrlFor(platform, settings),
    });
  };
  return { middleware, retired, clearCache: clear };
};

const defaultGate = createGate();

/** Express middleware for request-ACTION routes (never for reads). */
const requireSupportedAppVersion = (req, res, next) => defaultGate.middleware(req, res, next);
const retiredRequestEndpoint = (req, res) => defaultGate.retired(req, res);
const clearCache = () => defaultGate.clearCache();

module.exports = {
  APP_VERSION_HEADER,
  APP_PLATFORM_HEADER,
  parseVersion,
  compareVersions,
  platformOf,
  evaluate,
  createGate,
  clearCache,
  requireSupportedAppVersion,
  retiredRequestEndpoint,
};
