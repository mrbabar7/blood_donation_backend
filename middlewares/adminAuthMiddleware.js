const jwt = require("jsonwebtoken");
const JWT_SECRET = require("../config/jwtSecret");
const Admin = require("../models/adminModel");
const AdminSession = require("../models/adminSessionModel");
const PlatformSettings = require("../models/platformSettingsModel");
const IpAllowlistEntry = require("../models/ipAllowlistModel");
const { roleHasPermission, ensureRolesFresh } = require("../config/adminPermissions");

// Minimal IPv4 CIDR match — no third-party dep, deliberately conservative:
// anything not a clean IPv4/CIDR match (IPv6, malformed input) is treated as
// "doesn't match" rather than throwing, so a bad entry can't 500 the login path.
function ipToInt(ip) {
  const parts = ip.trim().split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return null;
  return parts.reduce((acc, p) => (acc << 8) + Number(p), 0) >>> 0;
}
function ipMatchesCidr(ip, cidr) {
  const [range, bitsStr] = cidr.includes("/") ? cidr.split("/") : [cidr, "32"];
  const ipInt = ipToInt(ip);
  const rangeInt = ipToInt(range);
  const bits = Number(bitsStr);
  if (ipInt === null || rangeInt === null || Number.isNaN(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (rangeInt & mask);
}
// Strip a leading "::ffff:" IPv4-mapped-IPv6 prefix (common behind proxies).
function normalizeIp(ip) {
  return (ip || "").replace(/^::ffff:/, "");
}

// Deliberately separate from middlewares/authMiddleware.js (consumer auth). Tokens
// here carry { adminId, isAdmin: true } and are verified against the Admin
// collection, not User — an admin token can never be reused as a consumer token
// or vice versa, even though both are signed with the same JWT_SECRET.
const authCache = require("../utils/adminAuthCache");

const protectAdmin = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.startsWith("Bearer ") ? authHeader.split(" ")[1] : req.cookies?.adminToken;

    if (!token) {
      return res.status(401).json({ success: false, message: "Not authenticated" });
    }

    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded.isAdmin) {
      return res.status(403).json({ success: false, message: "Not an admin token" });
    }

    // Plain snapshot shared by concurrent requests (utils/adminAuthCache), turned into a PRIVATE document per
    // request so a controller that mutates/saves req.admin (e.g. 2FA setup) never touches shared state.
    const snap = await authCache.admin(decoded.adminId, () => Admin.findById(decoded.adminId).select("-password").lean());
    if (!snap || snap.status !== "active") {
      return res.status(401).json({ success: false, message: "Admin account not active" });
    }

    req.admin = Admin.hydrate(snap);
    req.adminSessionId = decoded.sessionId || null;
    await ensureRolesFresh();

    // A session revoked by "Sign out everywhere" / a password reset (Team & roles) is dead
    // within a few seconds (immediately on this server), regardless of the idle-lock setting below.
    let session = null;
    if (req.adminSessionId) {
      session = await authCache.session(req.adminSessionId, () => AdminSession.findById(req.adminSessionId).select("revoked lastActivityAt").lean());
      if (session && session.revoked) {
        return res.status(401).json({ success: false, message: "This session was ended. Please sign in again." });
      }
    }

    const settings = await authCache.settings(() => PlatformSettings.findOne().select("restrictAdminIpAllowlist autoLockAdminSessionMinutes").lean());

    // Idle-session auto-lock. 0/unset = disabled (fail open). Tokens minted before sessions existed have no
    // sessionId, so they're exempt until they re-login.
    // "Last activity" is now written at most about once a minute instead of on EVERY request (a database write per
    // API call); the idle check therefore has up to ~1 minute of granularity (never less than 1/3 of the limit).
    if (req.adminSessionId && settings?.autoLockAdminSessionMinutes) {
      if (session) {
        const limitMs = settings.autoLockAdminSessionMinutes * 60000;
        const last = new Date(session.lastActivityAt).getTime();
        const idleMs = Date.now() - last;
        if (idleMs > limitMs) {
          await AdminSession.updateOne({ _id: req.adminSessionId }, { $set: { revoked: true } });
          authCache.bustSession(req.adminSessionId);
          return res.status(401).json({ success: false, message: "Session locked after inactivity — please sign in again." });
        }
        if (idleMs > Math.min(60000, limitMs / 3)) {
          session.lastActivityAt = new Date(); // keep the cached snapshot in step with what we write
          AdminSession.updateOne({ _id: req.adminSessionId }, { $set: { lastActivityAt: session.lastActivityAt } }).catch(() => {});
        }
      }
    }

    // IP allowlist enforcement. Fail open by design: only enforce when the toggle is on AND there's at least
    // one entry, so a misconfigured/empty list can never lock every admin out of their own dashboard.
    if (settings?.restrictAdminIpAllowlist) {
      const entries = await authCache.allowlist(() => IpAllowlistEntry.find().select("cidr").lean());
      if (entries.length > 0) {
        const clientIp = normalizeIp(req.ip);
        const allowed = entries.some((e) => ipMatchesCidr(clientIp, e.cidr));
        if (!allowed) {
          return res.status(403).json({
            success: false,
            message: "Your network isn't on the admin IP allowlist. Contact a super-admin if this is unexpected.",
          });
        }
      }
    }

    next();
  } catch (error) {
    return res.status(401).json({ success: false, message: "Invalid or expired admin session" });
  }
};

// Server-side permission gate — the actual security boundary, not just a hidden
// sidebar link. Usage: requirePermission(PERMISSIONS.APPROVE_VERIFICATION)
const requirePermission = (permission) => (req, res, next) => {
  if (!req.admin) {
    return res.status(401).json({ success: false, message: "Not authenticated" });
  }
  if (!roleHasPermission(req.admin.role, permission)) {
    return res.status(403).json({ success: false, message: "Your role doesn't have permission to do this." });
  }
  next();
};

// For PUBLIC routes that show more to admins (e.g. inactive Our Heroes). A request
// without an admin token — including a normal user's Bearer token — just continues
// as an anonymous/public request. A request that DOES carry an admin token goes
// through the full protectAdmin checks (active account, session lock, IP allowlist).
const optionalAdmin = (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.startsWith("Bearer ") ? authHeader.split(" ")[1] : req.cookies?.adminToken;
    if (!token) return next();
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded || !decoded.isAdmin) return next();
  } catch {
    return next(); // not a valid admin token => treat as public
  }
  return protectAdmin(req, res, next);
};

module.exports = { protectAdmin, requirePermission, optionalAdmin };
