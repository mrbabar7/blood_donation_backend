// One place that raises "something needs staff attention":
//   1. saves it to the persistent feed (AdminNotification) — survives reloads, readable later,
//   2. pushes it LIVE to every signed-in admin who is allowed to see it (socket rooms per permission),
//   3. optionally emails staff (per-admin preferences + the global admin-alert settings), throttled.
// Everything is fire-and-forget: a failure here can never break the request that triggered it.
const { AdminNotification, AdminNotificationPrefs, CATEGORIES } = require("../models/adminNotificationModel");

// Which permission is needed to see each category (null = every admin).
const CATEGORY_PERMISSION = {
  support: "support_inbox",
  verification: "approve_verification",
  requests: "view_donors_requests",
  reviews: "manage_content",
  community: "manage_content",
  safety: "monitor_chats",
  security: "manage_security",
  users: "view_donors_requests",
  calls: "support_calls",
  system: null,
};

const CATEGORY_LABELS = {
  support: "Support chats", verification: "Organisation verification", requests: "Blood requests", reviews: "Reviews",
  community: "Community & heroes", safety: "Chat safety flags", security: "Security & privacy", users: "Users", calls: "Support calls", system: "System",
};

const lazySocket = () => require("./socketService");
const adminUrl = () => String(process.env.ADMIN_DASHBOARD_URL || "").split(",")[0].trim().replace(/\/$/, "");

// ---- throttling -------------------------------------------------------------
const lastEmail = new Map(); // `${email}|${type}` -> { at, suppressed }
function emailGate(email, type, minMinutes) {
  const k = `${email}|${type}`;
  const now = Date.now();
  if (lastEmail.size > 5000) for (const [key, v] of lastEmail) if (now - v.at > 3600000) lastEmail.delete(key);
  const prev = lastEmail.get(k);
  if (prev && now - prev.at < minMinutes * 60000) { prev.suppressed += 1; return { send: false, count: 0 }; }
  const count = prev ? prev.suppressed + 1 : 1;
  lastEmail.set(k, { at: now, suppressed: 0 });
  return { send: true, count };
}

// ---- recipients -------------------------------------------------------------
async function emailRecipients(category, permission) {
  const { adminAlertSettings } = require("../email-sender/emailConfig");
  const cfg = adminAlertSettings();
  const out = new Map(); // email -> true
  const Admin = require("../models/adminModel");
  const { permissionsFor, ensureRolesFresh } = require("../config/adminPermissions");
  await ensureRolesFresh();

  const admins = await Admin.find({ status: "active" }).select("email role").lean();
  const eligible = admins.filter((a) => !permission || permissionsFor(a.role).includes(permission));
  const prefs = await AdminNotificationPrefs.find({ adminId: { $in: eligible.map((a) => a._id) } }).lean();
  const prefById = new Map(prefs.map((p) => [String(p.adminId), p]));

  for (const a of eligible) {
    const p = prefById.get(String(a._id));
    const mine = p && p.email ? (p.email instanceof Map ? p.email.get(category) : p.email[category]) : undefined;
    // An admin's own choice wins; otherwise follow the global admin-alert categories.
    const wanted = mine !== undefined ? !!mine : cfg.enabled && cfg.categories.includes(category);
    if (wanted && a.email) out.set(a.email.toLowerCase(), true);
  }
  if (cfg.enabled && cfg.categories.includes(category)) (cfg.extraRecipients || []).forEach((e) => e && out.set(String(e).toLowerCase(), true));
  return { emails: [...out.keys()], minInterval: cfg.minIntervalMinutes };
}

async function sendEmails({ category, type, title, message, link, severity, permission }) {
  try {
    const { isConfigured } = require("../email-sender/emailConfig");
    if (!isConfigured()) return;
    const { emails, minInterval } = await emailRecipients(category, permission);
    if (!emails.length) return;
    const { render } = require("../email-sender/templates");
    const { queueEmail } = require("../email-sender/emailService");
    for (const to of emails.slice(0, 50)) {
      const gate = emailGate(to, type, minInterval);
      if (!gate.send) continue;
      const { subject, html } = render("adminAlert", { title, message, link: adminUrl() ? `${adminUrl()}${link || ""}` : "", severity, category, count: gate.count }, "en");
      queueEmail(to, subject, html, { template: "adminAlert" });
    }
  } catch (err) {
    console.error("[admin-notify] email failed:", err && err.message);
  }
}

// ---- main entry -------------------------------------------------------------
async function notifyAdmins({ type, category = "system", title, message = "", link = "", severity = "info", meta = {}, email = true }) {
  try {
    if (!title) return null;
    const cat = CATEGORIES.includes(category) ? category : "system";
    const permission = CATEGORY_PERMISSION[cat] || null;
    const doc = await AdminNotification.create({ type: type || cat, category: cat, severity, title: String(title).slice(0, 160), message: String(message).slice(0, 600), link, permission, meta });
    const payload = toClient(doc.toObject());
    try { lazySocket().emitToAdminPerm(permission, "admin:notification", payload); } catch (_) {}
    if (email) sendEmails({ category: cat, type: type || cat, title, message, link, severity, permission }).catch(() => {});
    return doc;
  } catch (err) {
    console.error("[admin-notify] failed:", err && err.message);
    return null;
  }
}

// Shape sent to the dashboard (per-admin read state is added by the REST layer).
function toClient(n, adminId) {
  return {
    _id: String(n._id), type: n.type, category: n.category, severity: n.severity, title: n.title, message: n.message,
    link: n.link, createdAt: n.createdAt, meta: n.meta || {},
    read: adminId ? (n.readBy || []).some((id) => String(id) === String(adminId)) : false,
  };
}

module.exports = { notifyAdmins, toClient, CATEGORY_PERMISSION, CATEGORY_LABELS, CATEGORIES };
