const PlatformSettings = require("../models/platformSettingsModel");

// Maintenance mode (admin dashboard > App Control). Default is OFF, and the
// check FAILS OPEN: if the settings read errors, traffic flows as normal.
// Admin dashboard traffic, health probes and the public config endpoints are
// always exempt so staff can switch maintenance off again and the app can
// read the message to show.
const EXEMPT_PREFIXES = ["/admin", "/health", "/ready", "/app-config", "/feature-flags", "/socket.io", "/our-heroes", "/api/our-heroes"];

let cache = { at: 0, value: null };
const TTL_MS = 5000;

async function readSettings() {
  if (Date.now() - cache.at < TTL_MS) return cache.value;
  const doc = await PlatformSettings.findOne().select("maintenanceMode maintenanceMessage").lean();
  cache = { at: Date.now(), value: doc || {} };
  return cache.value;
}

module.exports = async function maintenanceMiddleware(req, res, next) {
  try {
    if (req.method === "OPTIONS") return next();
    if (EXEMPT_PREFIXES.some((p) => req.path === p || req.path.startsWith(p + "/"))) return next();
    const s = await readSettings();
    if (s && s.maintenanceMode) {
      return res.status(503).json({
        success: false,
        code: "MAINTENANCE_MODE",
        message: s.maintenanceMessage || "We're making improvements and will be back shortly.",
      });
    }
    return next();
  } catch (_) {
    return next();
  }
};
module.exports.clearCache = () => { cache = { at: 0, value: null }; };
