// Where Google sign-in may send the one-time code, and the signed state that carries the
// choice through Google and back.
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const JWT_SECRET = require("./jwtSecret");

const APP_RETURN_URL = "blooddonation://google-auth-success";
const STATE_SECRET = crypto.createHmac("sha256", JWT_SECRET).update("google-sign-in-state").digest("hex");
const STATE_TTL_SECONDS = 15 * 60;

// GOOGLE_APP_REDIRECT_URIS (comma separated) may add exact addresses, such as a staging build's.
const allowedReturnUrls = () => [
  APP_RETURN_URL,
  ...String(process.env.GOOGLE_APP_REDIRECT_URIS || "").split(",").map((s) => s.trim()).filter(Boolean),
];

/** The exact allowed address, or null. An empty value means the app's own address. */
function returnUrlFor(value) {
  if (value === undefined || value === "") return APP_RETURN_URL;
  return typeof value === "string" && allowedReturnUrls().includes(value) ? value : null;
}

const CALLBACK_PATH = "/auth/google/callback";

/**
 * Where Google sends the person back to: GOOGLE_CALLBACK_URL of this server, and nothing else.
 * Null when it is missing or could never reach the callback route. There is no default, so one
 * environment can't send people to another one's server.
 */
function callbackUrl() {
  const value = String(process.env.GOOGLE_CALLBACK_URL || "").trim();
  if (!URL.canParse(value)) return null;
  const { protocol, pathname, search, hash } = new URL(value);
  const reachable = [CALLBACK_PATH, `/api${CALLBACK_PATH}`].includes(pathname);
  return /^https?:$/.test(protocol) && reachable && !search && !hash ? value : null;
}

// RFC 7636 (PKCE, S256): the app keeps a secret and sends only its hash with the first request.
const isChallenge = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
/** The hash that belongs to a secret, or null when it is not a valid secret. */
const challengeFor = (verifier) =>
  typeof verifier === "string" && /^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
    ? crypto.createHash("sha256").update(verifier).digest("base64url")
    : null;

const signState = ({ platform, returnUrl, challenge }) =>
  jwt.sign({ platform, returnUrl, challenge, nonce: crypto.randomBytes(12).toString("base64url") }, STATE_SECRET, {
    expiresIn: STATE_TTL_SECONDS,
  });

/** The state this server signed, or null when it is missing, changed or too old. */
function readState(value) {
  if (typeof value !== "string") return null;
  try {
    const state = jwt.verify(value, STATE_SECRET, { algorithms: ["HS256"] });
    if (state.platform === "web") return state;
    return state.platform === "mobile" && returnUrlFor(state.returnUrl) ? state : null;
  } catch {
    return null;
  }
}

module.exports = { APP_RETURN_URL, callbackUrl, returnUrlFor, isChallenge, challengeFor, signState, readState };
