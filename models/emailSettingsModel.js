const mongoose = require("mongoose");

// Singleton: SMTP configuration managed from the admin dashboard (Email center).
// The password is stored ENCRYPTED (utils/secretBox) and is never returned by any API.
// When this document is missing/disabled the server keeps using the EMAIL_* variables in .env,
// so existing deployments continue to work with no change.
const emailSettingsSchema = new mongoose.Schema(
  {
    // Use these SMTP details instead of the .env ones.
    useCustomSmtp: { type: Boolean, default: false },
    host: { type: String, default: "", trim: true, maxlength: 200 },
    port: { type: Number, default: 587, min: 1, max: 65535 },
    secure: { type: Boolean, default: false }, // true = implicit TLS (usually port 465)
    username: { type: String, default: "", trim: true, maxlength: 200 },
    passwordEnc: { type: String, default: "" },
    fromName: { type: String, default: "", trim: true, maxlength: 100 },
    fromEmail: { type: String, default: "", trim: true, lowercase: true, maxlength: 200 },
    replyTo: { type: String, default: "", trim: true, lowercase: true, maxlength: 200 },
    tlsStrict: { type: Boolean, default: false },
    // Master switch for every ACTIVITY email to customers (OTP / security mails are never blocked).
    customerEmailsEnabled: { type: Boolean, default: true },
    // Emails sent to staff when something needs attention.
    adminAlerts: {
      enabled: { type: Boolean, default: false },
      categories: { type: [String], default: ["verification", "security", "safety"] },
      extraRecipients: { type: [String], default: [] },
      minIntervalMinutes: { type: Number, default: 5, min: 0, max: 1440 },
    },
    lastTest: {
      at: { type: Date, default: null },
      ok: { type: Boolean, default: null },
      message: { type: String, default: "" },
      by: { type: String, default: "" },
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("EmailSettings", emailSettingsSchema);
