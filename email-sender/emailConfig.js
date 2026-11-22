// Resolves the SMTP configuration used by emailService:
//   1. SMTP saved from the admin dashboard (Email center), when "use custom SMTP" is on, else
//   2. the EMAIL_* variables in .env (exactly the behaviour the app had before).
// Reads are synchronous from a small cache (refreshed every 30 s and whenever settings are
// saved) so mailer.enabled() and friends stay synchronous.
const { safeDecrypt } = require("../utils/secretBox");

const TTL_MS = 30 * 1000;
let cache = { doc: null, at: 0 };
let inflight = null;

const model = () => require("../models/emailSettingsModel");

async function refresh() {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      cache = { doc: (await model().findOne().lean()) || null, at: Date.now() };
    } catch (_) {
      // DB unavailable: keep the last good value (fail open to .env behaviour).
      cache = { doc: cache.doc, at: Date.now() };
    } finally {
      inflight = null;
    }
    return cache.doc;
  })();
  return inflight;
}

async function ensureFresh() {
  if (Date.now() - cache.at > TTL_MS) await refresh();
  return cache.doc;
}

// Never blocks: returns the cached value and kicks off a background refresh when stale.
function peek() {
  if (Date.now() - cache.at > TTL_MS) refresh().catch(() => {});
  return cache.doc;
}

function invalidate() {
  cache = { doc: null, at: 0 };
}

const envConfig = () => ({
  source: "env",
  host: process.env.EMAIL_HOST || "mail.blooddonation.pk",
  port: Number(process.env.EMAIL_PORT) || 587,
  secure: (Number(process.env.EMAIL_PORT) || 587) === 465,
  user: process.env.EMAIL_USER || "",
  pass: process.env.EMAIL_PASS || "",
  fromName: "",
  fromEmail: process.env.EMAIL_USER || "",
  replyTo: "",
  tlsStrict: process.env.EMAIL_TLS_STRICT === "true",
});

// Turns a settings document into a transport config. Returns null if it is incomplete.
function fromDoc(doc) {
  if (!doc || !doc.useCustomSmtp || !doc.host || !doc.username || !doc.passwordEnc) return null;
  const pass = safeDecrypt(doc.passwordEnc);
  if (!pass) return null;
  return {
    source: "db",
    host: doc.host,
    port: Number(doc.port) || 587,
    secure: !!doc.secure,
    user: doc.username,
    pass,
    fromName: doc.fromName || "",
    fromEmail: doc.fromEmail || doc.username,
    replyTo: doc.replyTo || "",
    tlsStrict: !!doc.tlsStrict,
  };
}

// The active config (db first, then env). `pass` is included — never expose this object.
function resolveSync() {
  return fromDoc(peek()) || envConfig();
}

const hasCredentials = (cfg) => !!(cfg && cfg.user && cfg.pass);

// True when emails can be sent at all.
function isConfigured() {
  return hasCredentials(resolveSync());
}

// Master switch for non-critical customer emails (the dashboard toggle AND the legacy env flag).
function customerEmailsEnabled() {
  if (process.env.EMAIL_NOTIFICATIONS_ENABLED === "false") return false;
  const doc = peek();
  return !(doc && doc.customerEmailsEnabled === false);
}

const adminAlertSettings = () => {
  const d = peek();
  const a = (d && d.adminAlerts) || {};
  return {
    enabled: !!a.enabled,
    categories: a.categories || ["verification", "security", "safety"],
    extraRecipients: a.extraRecipients || [],
    minIntervalMinutes: a.minIntervalMinutes === undefined ? 5 : a.minIntervalMinutes,
  };
};

module.exports = { refresh, ensureFresh, invalidate, resolveSync, fromDoc, envConfig, isConfigured, customerEmailsEnabled, adminAlertSettings, peek };
