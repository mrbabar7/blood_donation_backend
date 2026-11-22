// Admin-edited email templates. The built-in templates in templates.js stay the default; an
// override (subject and/or body, per language) is applied on top when one exists and is enabled.
//   - placeholders such as {name} are filled with HTML-escaped values
//   - the body is sanitised (utils/htmlSanitize) and placed inside the standard branded shell
//   - security-critical emails (codes, sign-in / password alerts) are SUBJECT-ONLY: their body is locked
const { APP_NAME, APP_URL, SUPPORT_EMAIL, fill } = require("./brand");
const { sanitizeEmailHtml } = require("../utils/htmlSanitize");

const LOCKED_BODY = new Set(["otp", "loginAlert", "passwordChanged", "emailChangedOld", "emailChangedNew", "accountDeleted"]);
const TTL_MS = 30 * 1000;

let cache = { map: new Map(), at: 0 };
let inflight = null;

async function refresh() {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const docs = await require("../models/emailTemplateOverrideModel").find({ enabled: true }).lean();
      const map = new Map();
      docs.forEach((d) => map.set(`${d.key}|${d.lang}`, d));
      cache = { map, at: Date.now() };
    } catch (_) {
      cache = { map: cache.map, at: Date.now() };
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

const get = (key, lang) => {
  if (Date.now() - cache.at > TTL_MS) refresh().catch(() => {});
  return cache.map.get(`${key}|${lang}`) || null;
};
const invalidate = () => { cache.at = 0; };

const fmtValue = (v) => {
  if (v instanceof Date) {
    try { return v.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Karachi" }); } catch (_) { return v.toISOString(); }
  }
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return "";
  return String(v);
};

const varsFor = (data = {}) => {
  const out = {
    appName: APP_NAME,
    appUrl: APP_URL,
    supportEmail: SUPPORT_EMAIL() || "",
    year: String(new Date().getFullYear()),
  };
  Object.keys(data || {}).forEach((k) => { out[k] = fmtValue(data[k]); });
  return out;
};

// Plain-text fill for subjects: no HTML escaping, no line breaks.
const fillText = (tpl, vars) =>
  String(tpl || "").replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)).replace(/[\r\n]+/g, " ").trim();

const isBodyLocked = (key) => LOCKED_BODY.has(key);

// Pure: builds { subject, bodyHtml } from raw override fields. Used by both the live send path
// and the dashboard's live preview.
function compose({ key, subject, bodyHtml, data }) {
  const vars = varsFor(data);
  const out = {};
  if (subject && subject.trim()) out.subject = fillText(subject, vars).slice(0, 200);
  if (bodyHtml && bodyHtml.trim() && !isBodyLocked(key)) out.bodyHtml = fill(sanitizeEmailHtml(bodyHtml), vars);
  return out;
}

// Called by templates.render(). Returns null when there is no active override.
function resolve(key, data, lang) {
  const o = get(key, lang === "ur" ? "ur" : "en");
  if (!o) return null;
  const out = compose({ key, subject: o.subject, bodyHtml: o.bodyHtml, data });
  return out.subject || out.bodyHtml ? out : null;
}

module.exports = { resolve, compose, refresh, invalidate, isBodyLocked, varsFor, LOCKED_BODY };
