const mongoose = require("mongoose");

// A report about a service conversation or one of its messages, made by the person or
// by the organization's staff. The platform team reviews it. The reported message is
// copied so the evidence survives a later withdrawal.
const REASONS = ["harassment", "spam", "scam", "inappropriate", "privacy", "other"];

const schema = new mongoose.Schema(
  {
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: "Conversation", required: true },
    messageId: { type: mongoose.Schema.Types.ObjectId, default: null },
    reporterId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    reporterSide: { type: String, enum: ["user", "org"], required: true },
    reason: { type: String, enum: REASONS, required: true },
    note: { type: String, default: "", maxlength: 500 },
    // The reported person (the other side's sender, when a message is reported).
    reportedUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    reportedSide: { type: String, enum: ["user", "org", ""], default: "" },
    snapshot: {
      text: { type: String, default: "" },
      type: { type: String, default: "" },
      senderName: { type: String, default: "" },
      sentAt: { type: Date, default: null },
    },
    status: { type: String, enum: ["open", "dismissed", "actioned"], default: "open" },
    resolution: { type: String, default: "" },
    adminNote: { type: String, default: "" },
    reviewedBy: { type: String, default: "" },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
schema.index({ status: 1, createdAt: -1 });
schema.index({ conversationId: 1, reporterId: 1, messageId: 1 }, { unique: true });

module.exports = mongoose.model("ConversationReport", schema);
module.exports.REASONS = REASONS;
