// models/userModel.js
const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, unique: true, sparse: true, lowercase: true },
    phone: { type: String, unique: true, sparse: true, trim: true },
    password: { type: String, required: false },
    googleId: { type: String, unique: true, sparse: true },
    // How this account was created: "google" | "manual" | "phone". Set ONLY by
    // the server at account creation (never from a request body). Older
    // accounts have no value and are derived - see utils/authProvider.js.
    authProvider: { type: String, enum: ["google", "manual", "phone"], default: undefined },
    profilePicture: { type: String, default: "" },
    otp: { type: String },
    otpExpires: { type: Date },
    isVerified: { type: Boolean, default: false },
    token: { type: String, default: null },
    pushToken: { type: String, default: null },
    fcmToken: { type: String, default: null },
    // Expo push token (ExponentPushToken[...]) — used for chat pushes via
    // expo-server-sdk when present; chat falls back to fcmToken otherwise.
    expoPushToken: { type: String, default: null },
    // 2: this person's app draws chat notifications itself (one per conversation), so the
    // server sends it data only. Set when the app registers its push token.
    chatPushVersion: { type: Number, default: 0 },
    // Apple PushKit VoIP token — distinct from fcmToken/pushToken above.
    // Regular push can't reliably wake a killed iOS app for an incoming call;
    // PushKit is the mechanism Apple provides specifically for that. See
    // services/socketService.js's sendVoipPushNotification.
    voipPushToken: { type: String, default: null },
    isOnline: { type: Boolean, default: false }, // Syncs with Socket.io connections
    // Admin account controls (Users screen of the admin dashboard). Additive and
    // defaulted: every existing account is simply "not banned".
    isBanned: { type: Boolean, default: false },
    banReason: { type: String, default: "" },
    bannedAt: { type: Date, default: null },
    // Private staff notes about the account — never exposed to the consumer app.
    adminNotes: { type: String, default: "" },
    // Chat moderation (admin dashboard > Chat monitor). A muted user can still use the rest of the app.
    chatMutedUntil: { type: Date, default: null },
    chatMuteReason: { type: String, default: "" },
    chatWarnings: { type: Number, default: 0 },
    lastSeen: { type: Date, default: Date.now },
    // App language last seen from this user (X-Lang header) — lets emails that
    // are triggered by someone else's action still arrive in the right language.
    language: { type: String, enum: ["en", "ur"], default: "en" },
    // Set when a resting donor deletes only the donor profile, so registering again
    // continues the same rest period (D-24). Null when not resting.
    donorRest: {
      until: { type: Date, default: null },
      lastDonationDate: { type: Date, default: null },
    },
    pendingEmail: { type: String, default: null },
    emailChangeOtp: { type: String, default: null },
    emailChangeOtpExpires: { type: Date, default: null },
    // Notification preferences screen (Profile > Notification preferences).
    // Every category defaults to the design's initial state; a missing field on
    // an older document falls back to these same defaults when read, so no
    // existing user needs migrating. Emergency alerts for an active donor are
    // deliberately NOT here — they can't be switched off (see
    // utils/notificationPrefs.js).
    notificationPrefs: {
      newRequests: { type: Boolean, default: true },
      statusChanges: { type: Boolean, default: true },
      chatMessages: { type: Boolean, default: true },
      incomingCalls: { type: Boolean, default: true },
      eligibilityReminders: { type: Boolean, default: true },
      // Chat privacy: message text in notifications, and online status / last seen.
      messagePreviews: { type: Boolean, default: true },
      onlineStatus: { type: Boolean, default: true },
      // The main push switch of an account without a donor profile (utils/notificationPrefs.js).
      pushEnabled: { type: Boolean, default: true },
    },
  },
  { timestamps: true },
);

// Indexes for the admin dashboard's hot queries (before these, each was a full scan of the Users collection):
//  - live counters:  countDocuments({ isOnline: true }) / ({ createdAt >= 24h }) run on every dashboard poll
//  - Users screen:   newest/oldest/last-seen sorting, "unverified" and "banned" filters and counts
userSchema.index({ isOnline: 1 }, { partialFilterExpression: { isOnline: true } });
userSchema.index({ createdAt: -1 });
userSchema.index({ lastSeen: -1 });
userSchema.index({ isVerified: 1 });
userSchema.index({ isBanned: 1 }, { partialFilterExpression: { isBanned: true } });

const userModel = mongoose.model("User", userSchema);
module.exports = userModel;
