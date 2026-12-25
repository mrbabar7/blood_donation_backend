const mongoose = require("mongoose");

// Persistent feed behind the dashboard bell. One document per event; read/dismissed state is
// tracked per admin so one person clearing a notification never hides it from a colleague.
const CATEGORIES = ["support", "verification", "requests", "reviews", "safety", "security", "users", "community", "calls", "system"];

const adminNotificationSchema = new mongoose.Schema(
  {
    type: { type: String, required: true, trim: true, maxlength: 60 },
    category: { type: String, enum: CATEGORIES, default: "system", index: true },
    severity: { type: String, enum: ["info", "success", "warning", "critical"], default: "info" },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    message: { type: String, default: "", trim: true, maxlength: 600 },
    // Dashboard route to open when the notification is clicked, e.g. "/organization-applications".
    link: { type: String, default: "", maxlength: 200 },
    // Permission key an admin needs to SEE this (null = every admin). Enforced server-side.
    permission: { type: String, default: null },
    meta: { type: mongoose.Schema.Types.Mixed, default: {} },
    readBy: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    dismissedBy: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  },
  { timestamps: true }
);
adminNotificationSchema.index({ createdAt: -1 });
// Keep the feed lean: notifications expire after 90 days.
adminNotificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });

// Per-admin delivery preferences. Absent keys fall back to the defaults in the service.
const prefsSchema = new mongoose.Schema(
  {
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", required: true, unique: true },
    inApp: { type: Map, of: Boolean, default: {} },
    email: { type: Map, of: Boolean, default: {} },
    sound: { type: Boolean, default: true },
    desktop: { type: Boolean, default: false },
  },
  { timestamps: true }
);

module.exports = {
  AdminNotification: mongoose.model("AdminNotification", adminNotificationSchema),
  AdminNotificationPrefs: mongoose.model("AdminNotificationPrefs", prefsSchema),
  CATEGORIES,
};
