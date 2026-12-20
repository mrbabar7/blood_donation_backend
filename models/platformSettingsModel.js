const mongoose = require("mongoose");

// Singleton document (there's only ever one) — real platform configuration an
// admin can actually change, not a display-only mockup.
const platformSettingsSchema = new mongoose.Schema(
  {
    defaultLanguage: { type: String, default: "en" },
    criticalRequestAlertMinutes: { type: Number, default: 15 },
    donorDataRetentionYears: { type: Number, default: 5 },
    require2FAForAdmins: { type: Boolean, default: false },
    restrictAdminIpAllowlist: { type: Boolean, default: false },
    blockLoginsFromUnknownCountries: { type: Boolean, default: false },
    autoLockAdminSessionMinutes: { type: Number, default: 15 },

    // ---- App control (admin dashboard > App Control) ----
    // Maintenance mode: when ON, the API answers 503 {code:"MAINTENANCE_MODE"} to every
    // non-admin request (see middlewares/maintenanceMiddleware.js). Default OFF.
    maintenanceMode: { type: Boolean, default: false },
    maintenanceMessage: { type: String, default: "We're making improvements and will be back shortly." },
    // Version gate, exposed to the app through GET /app-config.
    minAppVersion: { type: String, default: "" },
    latestAppVersion: { type: String, default: "" },
    forceUpdate: { type: Boolean, default: false },
    // Oldest app version allowed to perform blood-request ACTIONS (send, accept,
    // cancel, complete, hide…). Empty = no restriction. Older or unidentified builds
    // can still read their requests but get "update required" for actions
    // (owner decision D-5; middlewares/requestActionVersionGate.js). Dotted numbers only.
    minRequestActionVersion: {
      type: String,
      default: "",
      trim: true,
      match: [/^$|^\d{1,4}(\.\d{1,4}){0,3}$/, "Use a version like 1.2.0, or leave empty."],
    },
    appStoreUrl: { type: String, default: "" },
    playStoreUrl: { type: String, default: "" },
    // Contact details shown in the app's Help Center.
    supportEmail: { type: String, default: "" },
    supportPhone: { type: String, default: "" },
    supportHours: { type: String, default: "" },
    emergencyHelpline: { type: String, default: "" },
    // Turns the in-app "Chat with support" on/off without an app release.
    supportChatEnabled: { type: Boolean, default: true },
    // Turns in-app "Call support" on/off without an app release.
    supportCallsEnabled: { type: Boolean, default: true },
    // ---- Community controls (dashboard > App control) ----
    // Customers can post reviews. Off = new submissions are refused (existing reviews stay visible).
    reviewsEnabled: { type: Boolean, default: true },
    // New / edited reviews wait for a moderator before they appear in the app. Off = published instantly (legacy behaviour).
    reviewsRequireApproval: { type: Boolean, default: false },
    // Off = the "Our Heroes" directory returns nothing to the app.
    heroesEnabled: { type: Boolean, default: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model("PlatformSettings", platformSettingsSchema);
