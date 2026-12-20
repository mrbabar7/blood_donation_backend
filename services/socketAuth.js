// Socket.IO handshake authentication (security fix P-1, December 2026).
//
// Before this existed the real-time server accepted ANY connection and trusted
// whatever user id the client sent in `join_room` / `register_user`. Anyone who
// knew a user id could receive that user's private messages, notifications and
// call invites.
//
// Now every connection must prove who it is during the handshake:
//   - mobile app  : `io(url, { auth: { token: <access token> } })`
//   - admin panel : `io(url, { auth: { adminToken: <admin JWT> } })`
// The token is checked exactly like a REST request (signature, live server-side
// session, not revoked, not expired, account not suspended). The connected
// identity comes ONLY from the verified credential and is stored in
// `socket.data`. There is deliberately no fallback for clients that send no
// token: older app builds lose live Chat and Calling until they update.
//
// Pure + injectable so tests can run without a database.

const MAX_TIMER_MS = 2 ** 31 - 1; // setTimeout limit (~24.8 days)

// Error codes sent to the client in `connect_error.data.code`.
const SOCKET_AUTH_CODES = Object.freeze({
  AUTH_REQUIRED: "AUTH_REQUIRED", // no credential at all (older app builds)
  TOKEN_EXPIRED: "TOKEN_EXPIRED", // refresh the access token, then reconnect
  TOKEN_INVALID: "TOKEN_INVALID",
  SESSION_REVOKED: "SESSION_REVOKED", // logged out / revoked: sign in again
  SESSION_EXPIRED: "SESSION_EXPIRED",
  ACCOUNT_SUSPENDED: "ACCOUNT_SUSPENDED",
  ADMIN_INVALID: "ADMIN_INVALID",
  AUTH_UNAVAILABLE: "AUTH_UNAVAILABLE", // verification itself failed (DB down): retry later
});

const UPDATE_REQUIRED_MESSAGE =
  "Please update the app to the latest version to keep using live Chat and Calls.";

const str = (v) => (v == null ? "" : String(v));

// Never read the token from the query string: URLs end up in proxy and hosting logs.
function extractHandshakeCredentials(handshake = {}) {
  const auth = handshake.auth && typeof handshake.auth === "object" ? handshake.auth : {};
  const adminToken = typeof auth.adminToken === "string" ? auth.adminToken.trim() : "";
  let token = typeof auth.token === "string" ? auth.token.trim() : "";
  if (!token) {
    const h = str(handshake.headers && handshake.headers.authorization);
    if (/^Bearer\s+/i.test(h)) token = h.replace(/^Bearer\s+/i, "").trim();
  }
  if (token.length > 4096) token = "";
  return { token, adminToken: adminToken.length > 4096 ? "" : adminToken };
}

// Client address for the audit log. `trust proxy` is set to 1 for Express, so
// use the first hop the platform proxy added, else the direct peer.
function clientAddress(handshake = {}) {
  const xff = str(handshake.headers && handshake.headers["x-forwarded-for"]);
  const first = xff.split(",")[0].trim();
  return (first || str(handshake.address)).slice(0, 64);
}

function authError(code, message) {
  const err = new Error(message || code);
  err.data = { code, message: message || code };
  return err;
}

// Milliseconds until the JWT's `exp`, or null when it has none.
function msUntilExpiry(decodedExp, now = Date.now()) {
  if (!decodedExp || typeof decodedExp !== "number") return null;
  return Math.max(0, decodedExp * 1000 - now);
}

/**
 * Builds the `io.use` middleware.
 *   authenticateUser(token) -> { ok, user, session, code, message }   (utils/sessionService)
 *   authenticateAdmin(token) -> { ok, adminId, name } | { ok: false }
 *   decodeExp(token)        -> number|null (JWT exp, seconds)
 *   log(event, fields)      -> audit logger
 */
function createSocketAuthMiddleware({ authenticateUser, authenticateAdmin, decodeExp, log = () => {} }) {
  return async function socketAuthMiddleware(socket, next) {
    const hs = socket.handshake || {};
    const meta = {
      socketId: socket.id,
      ip: clientAddress(hs),
      userAgent: str(hs.headers && hs.headers["user-agent"]).slice(0, 200),
      appVersion: str(hs.auth && hs.auth.appVersion).slice(0, 40) || undefined,
    };
    const { token, adminToken } = extractHandshakeCredentials(hs);

    try {
      if (adminToken) {
        const admin = await authenticateAdmin(adminToken);
        if (!admin || !admin.ok) {
          log("socket_rejected", { ...meta, kind: "admin", code: SOCKET_AUTH_CODES.ADMIN_INVALID });
          return next(authError(SOCKET_AUTH_CODES.ADMIN_INVALID, "Admin session invalid"));
        }
        socket.data.kind = "admin";
        socket.data.verifiedAdminId = str(admin.adminId);
        socket.data.tokenExpiresInMs = msUntilExpiry(decodeExp(adminToken));
        log("socket_connected", { ...meta, kind: "admin", adminId: socket.data.verifiedAdminId });
        return next();
      }

      if (!token) {
        log("socket_rejected", { ...meta, kind: "user", code: SOCKET_AUTH_CODES.AUTH_REQUIRED });
        return next(authError(SOCKET_AUTH_CODES.AUTH_REQUIRED, UPDATE_REQUIRED_MESSAGE));
      }

      const result = await authenticateUser(token);
      if (!result || !result.ok) {
        const code = (result && result.code) || SOCKET_AUTH_CODES.TOKEN_INVALID;
        log("socket_rejected", { ...meta, kind: "user", code });
        return next(authError(code, (result && result.message) || "Not authorized"));
      }

      const userId = str(result.user && (result.user._id || result.user.id));
      if (!userId) {
        log("socket_rejected", { ...meta, kind: "user", code: SOCKET_AUTH_CODES.TOKEN_INVALID });
        return next(authError(SOCKET_AUTH_CODES.TOKEN_INVALID, "Not authorized"));
      }
      socket.data.kind = "user";
      socket.data.userId = userId;
      socket.data.sessionId = result.session ? str(result.session._id) : null;
      socket.data.tokenExpiresInMs = msUntilExpiry(decodeExp(token));
      log("socket_connected", { ...meta, kind: "user", userId, sessionId: socket.data.sessionId });
      return next();
    } catch (err) {
      log("socket_rejected", { ...meta, code: SOCKET_AUTH_CODES.AUTH_UNAVAILABLE, error: str(err && err.message).slice(0, 200) });
      return next(authError(SOCKET_AUTH_CODES.AUTH_UNAVAILABLE, "Could not verify the connection. Try again."));
    }
  };
}

// Disconnects the socket when its access token expires, so a socket can never
// outlive its credential. The app reconnects with a refreshed token.
function scheduleTokenExpiry(socket, onExpire) {
  const ms = socket.data && socket.data.tokenExpiresInMs;
  if (ms == null) return null;
  const timer = setTimeout(onExpire, Math.min(ms, MAX_TIMER_MS));
  if (typeof timer.unref === "function") timer.unref();
  return timer;
}

module.exports = {
  SOCKET_AUTH_CODES,
  UPDATE_REQUIRED_MESSAGE,
  extractHandshakeCredentials,
  clientAddress,
  createSocketAuthMiddleware,
  scheduleTokenExpiry,
  msUntilExpiry,
};
