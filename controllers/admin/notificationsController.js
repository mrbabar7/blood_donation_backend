// Admin notification center: the persistent feed behind the bell, plus per-admin preferences.
// Every admin only ever sees notifications their role is allowed to see (permission filter below).
const mongoose = require("mongoose");
const { AdminNotification, AdminNotificationPrefs, CATEGORIES } = require("../../models/adminNotificationModel");
const { CATEGORY_PERMISSION, CATEGORY_LABELS, toClient } = require("../../services/adminNotificationService");
const { permissionsFor } = require("../../config/adminPermissions");

const isId = (v) => mongoose.isValidObjectId(v);

// Only notifications this admin may see and hasn't dismissed.
const visibleFilter = (admin) => ({
  $and: [
    { $or: [{ permission: null }, { permission: { $exists: false } }, { permission: { $in: permissionsFor(admin.role) } }] },
    { dismissedBy: { $ne: admin._id } },
  ],
});

const visibleCategories = (admin) => {
  const perms = permissionsFor(admin.role);
  return CATEGORIES.filter((c) => !CATEGORY_PERMISSION[c] || perms.includes(CATEGORY_PERMISSION[c]));
};

// GET /admin/notifications?filter=all|unread&category=&page=&limit=
exports.list = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const base = visibleFilter(req.admin);
    const filter = { $and: [...base.$and] };
    if (req.query.category && visibleCategories(req.admin).includes(req.query.category)) filter.$and.push({ category: req.query.category });
    if (req.query.filter === "unread") filter.$and.push({ readBy: { $ne: req.admin._id } });
    const [rows, total, unread] = await Promise.all([
      AdminNotification.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AdminNotification.countDocuments(filter),
      AdminNotification.countDocuments({ $and: [...base.$and, { readBy: { $ne: req.admin._id } }] }),
    ]);
    res.status(200).json({
      success: true,
      notifications: rows.map((n) => toClient(n, req.admin._id)),
      unread,
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit) || 1, total },
    });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// GET /admin/notifications/unread-count
exports.unreadCount = async (req, res) => {
  try {
    const unread = await AdminNotification.countDocuments({ $and: [...visibleFilter(req.admin).$and, { readBy: { $ne: req.admin._id } }] });
    res.status(200).json({ success: true, unread });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// POST /admin/notifications/:id/read
exports.markRead = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    await AdminNotification.updateOne({ _id: req.params.id, ...{ $and: visibleFilter(req.admin).$and } }, { $addToSet: { readBy: req.admin._id } });
    res.status(200).json({ success: true });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// POST /admin/notifications/read-all
exports.markAllRead = async (req, res) => {
  try {
    const r = await AdminNotification.updateMany({ $and: [...visibleFilter(req.admin).$and, { readBy: { $ne: req.admin._id } }] }, { $addToSet: { readBy: req.admin._id } });
    res.status(200).json({ success: true, updated: r.modifiedCount ?? 0 });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// DELETE /admin/notifications/:id  — hides it for THIS admin only.
exports.dismiss = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    await AdminNotification.updateOne({ _id: req.params.id }, { $addToSet: { dismissedBy: req.admin._id, readBy: req.admin._id } });
    res.status(200).json({ success: true });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// DELETE /admin/notifications  — clears everything already read, for this admin only.
exports.clearRead = async (req, res) => {
  try {
    const r = await AdminNotification.updateMany({ $and: [...visibleFilter(req.admin).$and, { readBy: req.admin._id }] }, { $addToSet: { dismissedBy: req.admin._id } });
    res.status(200).json({ success: true, cleared: r.modifiedCount ?? 0 });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// ---- preferences ----------------------------------------------------------------
const toObj = (m) => (m instanceof Map ? Object.fromEntries(m) : m || {});

// GET /admin/notification-preferences
exports.getPrefs = async (req, res) => {
  try {
    const { adminAlertSettings } = require("../../email-sender/emailConfig");
    const global = adminAlertSettings();
    const p = (await AdminNotificationPrefs.findOne({ adminId: req.admin._id }).lean()) || {};
    const inApp = toObj(p.inApp), email = toObj(p.email);
    res.status(200).json({
      success: true,
      preferences: {
        sound: p.sound !== false,
        desktop: !!p.desktop,
        categories: visibleCategories(req.admin).map((c) => ({
          key: c, label: CATEGORY_LABELS[c],
          inApp: inApp[c] !== false,
          // Effective email default follows the global admin-alert settings until the admin chooses.
          email: email[c] !== undefined ? !!email[c] : global.enabled && global.categories.includes(c),
          emailIsDefault: email[c] === undefined,
        })),
      },
    });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// PUT /admin/notification-preferences { sound?, desktop?, categories: { [key]: { inApp?, email? } } }
exports.updatePrefs = async (req, res) => {
  try {
    const allowed = new Set(visibleCategories(req.admin));
    const set = {};
    if (req.body.sound !== undefined) set.sound = !!req.body.sound;
    if (req.body.desktop !== undefined) set.desktop = !!req.body.desktop;
    const cats = req.body.categories && typeof req.body.categories === "object" ? req.body.categories : {};
    for (const [key, v] of Object.entries(cats)) {
      if (!allowed.has(key) || !v || typeof v !== "object") continue;
      if (v.inApp !== undefined) set[`inApp.${key}`] = !!v.inApp;
      if (v.email !== undefined) set[`email.${key}`] = !!v.email;
    }
    if (Object.keys(set).length) await AdminNotificationPrefs.updateOne({ adminId: req.admin._id }, { $set: set }, { upsert: true });
    return exports.getPrefs(req, res);
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};
