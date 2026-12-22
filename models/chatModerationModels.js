const mongoose = require("mongoose");

// A message the automatic scanner (or a moderator) marked for review.
const chatFlagSchema = new mongoose.Schema(
  {
    messageId: { type: mongoose.Schema.Types.ObjectId, ref: "Message", required: true, index: true },
    requestId: { type: mongoose.Schema.Types.ObjectId, ref: "DonationRequest", required: true, index: true },
    senderId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    receiverId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    // Snapshot, so the evidence survives even if the sender later deletes the message.
    text: { type: String, default: "" },
    reasons: { type: [String], default: [] },
    severity: { type: String, enum: ["low", "medium", "high"], default: "low" },
    // "user_report": the receiving person reported the message from the chat screen.
    source: { type: String, enum: ["auto", "manual", "user_report"], default: "auto" },
    reporterId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    status: { type: String, enum: ["open", "dismissed", "actioned"], default: "open", index: true },
    reviewedBy: { type: String, default: "" },
    reviewedAt: { type: Date, default: null },
    resolution: { type: String, default: "" }, // e.g. "warned", "muted 24h", "dismissed", "banned"
    note: { type: String, default: "" },
  },
  { timestamps: true }
);
chatFlagSchema.index({ status: 1, createdAt: -1 });

// Single settings document for the automatic chat rules.
const chatRuleSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: true },
    detectPhoneNumbers: { type: Boolean, default: true },
    detectLinks: { type: Boolean, default: true },
    detectSocialHandles: { type: Boolean, default: true },
    detectProfanity: { type: Boolean, default: true },
    detectPersonalChat: { type: Boolean, default: true },
    detectMoneyRequests: { type: Boolean, default: true },
    customKeywords: { type: [String], default: [] },
    // Escalation, counted over the sender's flags in the last 30 days (dismissed ones don't count).
    autoWarnAtFlags: { type: Number, default: 3, min: 0, max: 50 }, // 0 = never
    autoMuteAtFlags: { type: Number, default: 6, min: 0, max: 100 }, // 0 = never
    autoMuteHours: { type: Number, default: 24, min: 1, max: 24 * 30 },
    warningMessage: {
      type: String,
      default: "Please use chat only for coordinating the blood request. Personal conversations, sharing contact details or payment requests aren't allowed and may restrict your chat access.",
    },
  },
  { timestamps: true }
);

module.exports = {
  ChatFlag: mongoose.model("ChatFlag", chatFlagSchema),
  ChatRule: mongoose.model("ChatRule", chatRuleSchema),
};
