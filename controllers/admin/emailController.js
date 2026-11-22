// Email center: SMTP settings (stored encrypted), connection + test sending, delivery log,
// and the template manager (preview, edit per language, reset). Settings & log need EDIT_SETTINGS;
// templates need MANAGE_CONTENT (see routes/adminRouter.js).
const fs = require("fs");
const path = require("path");
const EmailSettings = require("../../models/emailSettingsModel");
const EmailLog = require("../../models/emailLogModel");
const EmailTemplateOverride = require("../../models/emailTemplateOverrideModel");
const emailConfig = require("../../email-sender/emailConfig");
const customTemplates = require("../../email-sender/customTemplates");
const { TEMPLATE_REGISTRY, byKey } = require("../../email-sender/templateRegistry");
const { render } = require("../../email-sender/templates");
const { verifyConfig, sendWithConfig } = require("../../email-sender/emailService");
const { encrypt } = require("../../utils/secretBox");
const { sanitizeEmailHtml } = require("../../utils/htmlSanitize");
const { CATEGORIES } = require("../../models/adminNotificationModel");
const { writeAuditLog } = require("./auditLogController");

const audit = (req, action) => writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action, category: "platform" });
const fail = (res, code, message) => res.status(code).json({ success: false, message });
const EMAIL_RX = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/;
const HOST_RX = /^[a-zA-Z0-9]([a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/;
const str = (v, max) => String(v ?? "").trim().slice(0, max);

async function getDoc() {
  return (await EmailSettings.findOne()) || (await EmailSettings.create({}));
}

// Never returns the password — only whether one is stored.
function publicSettings(doc) {
  const o = doc.toObject ? doc.toObject() : doc;
  const { passwordEnc, __v, ...rest } = o;
  return { ...rest, passwordSet: !!passwordEnc };
}

// ---- rate limit for test actions (SMTP probing / mail bombing) -----------------
const hits = new Map();
function limited(adminId) {
  const now = Date.now();
  const arr = (hits.get(String(adminId)) || []).filter((t) => now - t < 60000);
  if (arr.length >= 8) { hits.set(String(adminId), arr); return true; }
  arr.push(now); hits.set(String(adminId), arr);
  return false;
}

// Validates SMTP fields from a request body; `base` = the stored doc to fall back to (for the password).
function parseSmtp(b, doc) {
  const errors = {};
  const out = {
    host: str(b.host, 200), port: Number(b.port), secure: !!b.secure, username: str(b.username, 200),
    fromName: str(b.fromName, 100), fromEmail: str(b.fromEmail, 200).toLowerCase(), replyTo: str(b.replyTo, 200).toLowerCase(), tlsStrict: !!b.tlsStrict,
  };
  if (!out.host || !HOST_RX.test(out.host)) errors.host = "Enter a valid SMTP host, e.g. smtp.gmail.com.";
  if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) errors.port = "Port must be between 1 and 65535.";
  if (!out.username) errors.username = "The SMTP username is required.";
  if (out.fromEmail && !EMAIL_RX.test(out.fromEmail)) errors.fromEmail = "Enter a valid From address.";
  if (out.replyTo && !EMAIL_RX.test(out.replyTo)) errors.replyTo = "Enter a valid Reply-To address.";
  const newPass = typeof b.password === "string" ? b.password : "";
  const passwordEnc = newPass ? encrypt(newPass) : doc.passwordEnc;
  if (!passwordEnc) errors.password = "Enter the SMTP password.";
  return { out, newPass, passwordEnc, errors };
}

// GET /admin/email/settings
exports.getSettings = async (req, res) => {
  try {
    const doc = await getDoc();
    const active = emailConfig.resolveSync();
    res.status(200).json({
      success: true,
      settings: publicSettings(doc),
      active: { source: active.source, host: active.host, port: active.port, user: active.user, configured: !!(active.user && active.pass) },
      envConfigured: !!(process.env.EMAIL_USER && process.env.EMAIL_PASS),
    });
  } catch (error) { fail(res, 500, error.message); }
};

// PUT /admin/email/settings
exports.updateSettings = async (req, res) => {
  try {
    const b = req.body || {};
    const doc = await getDoc();
    // Each section is optional so the dashboard can save SMTP, the customer-email switch and the staff
    // alerts independently without one overwriting the other.
    if (b.useCustomSmtp !== undefined) {
      const useCustomSmtp = !!b.useCustomSmtp;
      if (useCustomSmtp) {
        const { out, passwordEnc, errors } = parseSmtp(b, doc);
        if (Object.keys(errors).length) return res.status(400).json({ success: false, message: "Please fix the highlighted fields.", errors });
        Object.assign(doc, out, { passwordEnc });
      }
      doc.useCustomSmtp = useCustomSmtp;
    }
    if (b.customerEmailsEnabled !== undefined) doc.customerEmailsEnabled = !!b.customerEmailsEnabled;

    if (b.adminAlerts && typeof b.adminAlerts === "object") {
      const a = b.adminAlerts;
      const extras = Array.isArray(a.extraRecipients) ? a.extraRecipients.map((e) => str(e, 200).toLowerCase()).filter(Boolean) : [];
      if (extras.length > 10 || !extras.every((e) => EMAIL_RX.test(e))) return fail(res, 400, "Extra alert recipients must be up to 10 valid email addresses.");
      const cats = Array.isArray(a.categories) ? a.categories.filter((c) => CATEGORIES.includes(c)) : doc.adminAlerts.categories;
      const minutes = a.minIntervalMinutes === undefined ? doc.adminAlerts.minIntervalMinutes : Number(a.minIntervalMinutes);
      if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) return fail(res, 400, "The minimum interval must be between 0 and 1440 minutes.");
      doc.adminAlerts = { enabled: !!a.enabled, categories: cats, extraRecipients: [...new Set(extras)], minIntervalMinutes: Math.round(minutes) };
    }
    await doc.save();
    emailConfig.invalidate();
    await emailConfig.refresh();
    await audit(req, `Updated email settings (${doc.useCustomSmtp ? `custom SMTP ${doc.host}` : "using server .env SMTP"})`);
    res.status(200).json({ success: true, settings: publicSettings(doc) });
  } catch (error) { fail(res, 500, error.message); }
};

// Builds the transport config to TEST: the form values when sent, else what is saved.
async function testConfigFrom(b, doc) {
  if (b && b.host) {
    const { out, newPass, errors } = parseSmtp(b, doc);
    if (Object.keys(errors).length) return { errors };
    const { safeDecrypt } = require("../../utils/secretBox");
    return { cfg: { source: "db", host: out.host, port: out.port, secure: out.secure, user: out.username, pass: newPass || safeDecrypt(doc.passwordEnc), fromName: out.fromName, fromEmail: out.fromEmail || out.username, replyTo: out.replyTo, tlsStrict: out.tlsStrict } };
  }
  return { cfg: emailConfig.resolveSync() };
}

const niceError = (e) => {
  const m = String((e && e.message) || e || "Failed");
  if (/EAUTH|Invalid login|authentication/i.test(m)) return "The server rejected the username or password.";
  if (/ECONNREFUSED/i.test(m)) return "Connection refused — check the host and port.";
  if (/ENOTFOUND|EAI_AGAIN/i.test(m)) return "The host name could not be found.";
  if (/ETIMEDOUT|timeout/i.test(m)) return "The connection timed out — check the host, port and firewall.";
  if (/certificate|SSL|TLS|wrong version/i.test(m)) return "TLS problem — try toggling “Secure (SSL)” (use it with port 465 only) or turn strict TLS off.";
  return m.slice(0, 200);
};

// POST /admin/email/test-connection  (optionally with unsaved form values)
exports.testConnection = async (req, res) => {
  try {
    if (limited(req.admin._id)) return fail(res, 429, "Too many tests — wait a minute and try again.");
    const doc = await getDoc();
    const { cfg, errors } = await testConfigFrom(req.body, doc);
    if (errors) return res.status(400).json({ success: false, message: "Please fix the highlighted fields.", errors });
    if (!cfg.user || !cfg.pass) return fail(res, 400, "No SMTP credentials are configured yet.");
    try {
      await verifyConfig(cfg);
      res.status(200).json({ success: true, message: `Connected to ${cfg.host}:${cfg.port} successfully.` });
    } catch (e) {
      res.status(200).json({ success: false, message: niceError(e) });
    }
  } catch (error) { fail(res, 500, error.message); }
};

// POST /admin/email/send-test { to?, ...unsaved smtp values }
exports.sendTest = async (req, res) => {
  try {
    if (limited(req.admin._id)) return fail(res, 429, "Too many tests — wait a minute and try again.");
    const to = str(req.body.to || req.admin.email, 200).toLowerCase();
    if (!EMAIL_RX.test(to)) return fail(res, 400, "Enter a valid recipient address.");
    const doc = await getDoc();
    const { cfg, errors } = await testConfigFrom(req.body, doc);
    if (errors) return res.status(400).json({ success: false, message: "Please fix the highlighted fields.", errors });
    if (!cfg.user || !cfg.pass) return fail(res, 400, "No SMTP credentials are configured yet.");
    const { subject, html } = render("adminTest", { admin: req.admin.name }, "en");
    let ok = false, message = "";
    try { await sendWithConfig(cfg, { to, subject, html }); ok = true; message = `Test email sent to ${to}.`; }
    catch (e) { message = niceError(e); }
    doc.lastTest = { at: new Date(), ok, message, by: req.admin.name };
    await doc.save();
    await audit(req, `Sent a test email to ${to} (${ok ? "ok" : "failed"})`);
    res.status(200).json({ success: ok, message });
  } catch (error) { fail(res, 500, error.message); }
};

// GET /admin/email/log?status=&q=&page=&limit=
exports.getLog = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const filter = {};
    if (req.query.status === "sent" || req.query.status === "failed") filter.status = req.query.status;
    const q = str(req.query.q, 80);
    if (q) { const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"); filter.$or = [{ to: rx }, { subject: rx }, { template: rx }]; }
    const since = new Date(Date.now() - 24 * 3600 * 1000);
    const [rows, total, sent24, failed24] = await Promise.all([
      EmailLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      EmailLog.countDocuments(filter),
      EmailLog.countDocuments({ status: "sent", createdAt: { $gte: since } }),
      EmailLog.countDocuments({ status: "failed", createdAt: { $gte: since } }),
    ]);
    res.status(200).json({ success: true, logs: rows, stats: { sent24, failed24 }, pagination: { currentPage: page, totalPages: Math.ceil(total / limit) || 1, total } });
  } catch (error) { fail(res, 500, error.message); }
};

// ---------------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------------
const LOGO_DATA_URI = (() => {
  try { return `data:image/png;base64,${fs.readFileSync(path.join(__dirname, "../../email-sender/assets/logo-white.png")).toString("base64")}`; } catch (_) { return ""; }
})();
const forPreview = (html) => String(html).replace(/cid:brandlogo/g, LOGO_DATA_URI || "");
const langOf = (v) => (v === "ur" ? "ur" : "en");

// GET /admin/email/templates
exports.listTemplates = async (req, res) => {
  try {
    const overrides = await EmailTemplateOverride.find().select("key lang enabled updatedAt").lean();
    const map = {};
    overrides.forEach((o) => { (map[o.key] = map[o.key] || {})[o.lang] = { enabled: o.enabled, updatedAt: o.updatedAt }; });
    res.status(200).json({
      success: true,
      templates: TEMPLATE_REGISTRY.map((t) => ({ key: t.key, label: t.label, group: t.group, description: t.description, audience: t.audience, lockedBody: t.lockedBody, overrides: map[t.key] || {} })),
    });
  } catch (error) { fail(res, 500, error.message); }
};

// GET /admin/email/templates/:key
exports.getTemplate = async (req, res) => {
  try {
    const meta = byKey[req.params.key];
    if (!meta) return fail(res, 404, "Unknown template.");
    const overrides = await EmailTemplateOverride.find({ key: meta.key }).lean();
    const ov = (lang) => overrides.find((o) => o.lang === lang) || null;
    const defaults = {};
    for (const lang of ["en", "ur"]) {
      const d = render(meta.key, meta.sample, lang, { skipCustom: true });
      defaults[lang] = { subject: d.subject };
    }
    res.status(200).json({
      success: true,
      template: { key: meta.key, label: meta.label, group: meta.group, description: meta.description, audience: meta.audience, lockedBody: meta.lockedBody, vars: [...meta.vars, { name: "appName", hint: "App name" }, { name: "appUrl", hint: "Link to the app" }, { name: "supportEmail", hint: "Support email" }, { name: "year", hint: "Current year" }] },
      defaults,
      overrides: { en: ov("en"), ur: ov("ur") },
    });
  } catch (error) { fail(res, 500, error.message); }
};

// PUT /admin/email/templates/:key { lang, subject, bodyHtml, enabled }
exports.saveTemplate = async (req, res) => {
  try {
    const meta = byKey[req.params.key];
    if (!meta) return fail(res, 404, "Unknown template.");
    const lang = langOf(req.body.lang);
    const subject = str(req.body.subject, 200);
    const rawBody = String(req.body.bodyHtml || "");
    if (rawBody.length > 60000) return fail(res, 400, "The email body is too long.");
    if (meta.lockedBody && rawBody.trim()) return fail(res, 400, "This is a security email — only its subject can be changed.");
    const bodyHtml = sanitizeEmailHtml(rawBody).trim();
    if (!subject && !bodyHtml) return fail(res, 400, "Add a subject or a body, or reset the template to its default.");
    const known = new Set([...meta.vars.map((v) => v.name), "appName", "appUrl", "supportEmail", "year"]);
    const unknown = [...new Set([...(subject + " " + bodyHtml).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).filter((n) => !known.has(n)))];
    await EmailTemplateOverride.findOneAndUpdate(
      { key: meta.key, lang },
      { $set: { subject, bodyHtml, enabled: req.body.enabled !== false, updatedBy: req.admin.name } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
    );
    customTemplates.invalidate();
    await customTemplates.refresh();
    await audit(req, `Edited the “${meta.label}” email template (${lang.toUpperCase()})`);
    res.status(200).json({ success: true, warnings: unknown.length ? [`Unknown placeholders will appear as typed: ${unknown.map((u) => `{${u}}`).join(", ")}`] : [] });
  } catch (error) { fail(res, 500, error.message); }
};

// DELETE /admin/email/templates/:key/:lang — back to the built-in default.
exports.resetTemplate = async (req, res) => {
  try {
    const meta = byKey[req.params.key];
    if (!meta) return fail(res, 404, "Unknown template.");
    const lang = langOf(req.params.lang);
    await EmailTemplateOverride.deleteOne({ key: meta.key, lang });
    customTemplates.invalidate();
    await customTemplates.refresh();
    await audit(req, `Reset the “${meta.label}” email template (${lang.toUpperCase()}) to default`);
    res.status(200).json({ success: true });
  } catch (error) { fail(res, 500, error.message); }
};

// POST /admin/email/templates/:key/preview { lang, subject, bodyHtml } — renders WITHOUT saving.
exports.previewTemplate = async (req, res) => {
  try {
    const meta = byKey[req.params.key];
    if (!meta) return fail(res, 404, "Unknown template.");
    const lang = langOf(req.body.lang);
    const draft = customTemplates.compose({ key: meta.key, subject: str(req.body.subject, 200), bodyHtml: String(req.body.bodyHtml || "").slice(0, 60000), data: meta.sample });
    const { subject, html } = render(meta.key, meta.sample, lang, { override: draft });
    res.status(200).json({ success: true, subject, html: forPreview(html) });
  } catch (error) { fail(res, 500, error.message); }
};

// POST /admin/email/templates/:key/send-test { lang, to?, subject?, bodyHtml? } — through the ACTIVE SMTP.
exports.sendTemplateTest = async (req, res) => {
  try {
    if (limited(req.admin._id)) return fail(res, 429, "Too many tests — wait a minute and try again.");
    const meta = byKey[req.params.key];
    if (!meta) return fail(res, 404, "Unknown template.");
    const to = str(req.body.to || req.admin.email, 200).toLowerCase();
    if (!EMAIL_RX.test(to)) return fail(res, 400, "Enter a valid recipient address.");
    const cfg = emailConfig.resolveSync();
    if (!cfg.user || !cfg.pass) return fail(res, 400, "Email isn't configured yet — set up SMTP first.");
    const lang = langOf(req.body.lang);
    const draft = customTemplates.compose({ key: meta.key, subject: str(req.body.subject, 200), bodyHtml: String(req.body.bodyHtml || "").slice(0, 60000), data: meta.sample });
    const { subject, html } = render(meta.key, meta.sample, lang, { override: draft });
    try {
      await sendWithConfig(cfg, { to, subject: `[TEST] ${subject}`, html });
      await audit(req, `Sent a test of the “${meta.label}” template to ${to}`);
      res.status(200).json({ success: true, message: `Sent to ${to}.` });
    } catch (e) { res.status(200).json({ success: false, message: niceError(e) }); }
  } catch (error) { fail(res, 500, error.message); }
};

exports._internals = { parseSmtp, publicSettings, niceError };
