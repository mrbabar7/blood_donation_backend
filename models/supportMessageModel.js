const mongoose = require("mongoose");

// User <-> Admin support chat — distinct from the donor<->seeker Message model,
// which is scoped to an accepted DonationRequest instead.
//
// Every new field below is additive and defaulted, so conversations/messages
// created before the live-support upgrade keep working unchanged.
const supportMessageSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    senderType: { type: String, enum: ["user", "admin"], required: true },
    senderName: { type: String, required: true },
    text: { type: String, required: true, trim: true },
    // Which staff member wrote it (admin messages only).
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
    // Private staff-only note. NEVER returned by the consumer endpoints.
    isInternalNote: { type: Boolean, default: false },
    // Set by the app: a retry of the same send carries the same clientId and is stored once.
    clientId: { type: String, default: undefined, maxlength: 64 },
    // When the other side saw it (user -> admin messages: when staff opened the thread).
    readAt: { type: Date, default: null },
    // New Request Lifecycle "Report a Problem" (RL-95): the card the report is about.
    // Additive; plain support messages leave these empty.
    kind: { type: String, enum: ["message", "problem_report"], default: "message" },
    cardId: { type: mongoose.Schema.Types.ObjectId, ref: "DonationRequest", default: null },
  },
  { timestamps: true }
);
supportMessageSchema.index({ userId: 1, createdAt: 1 });
supportMessageSchema.index({ userId: 1, clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: "string" } } });

const supportConversationSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    subject: { type: String, default: "" },
    status: { type: String, enum: ["open", "resolved"], default: "open" },
    lastMessageAt: { type: Date, default: Date.now },
    // ---- live-support fields ----
    lastMessagePreview: { type: String, default: "" },
    lastSenderType: { type: String, enum: ["user", "admin", ""], default: "" },
    // How many user messages staff haven't opened yet (drives inbox badges).
    unreadByAdmin: { type: Number, default: 0 },
    priority: { type: String, enum: ["low", "normal", "high", "urgent"], default: "normal" },
    tags: { type: [String], default: [] },
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
    assignedName: { type: String, default: "" },
    // Response-time tracking (real timestamps; averages are computed from these).
    waitingSince: { type: Date, default: null }, // set when a user message is awaiting a reply
    firstResponseAt: { type: Date, default: null },
    resolvedAt: { type: Date, default: null },
    resolvedBy: { type: String, default: "" },
    // Cards this user reported a problem about (Report a Problem, RL-95). Additive.
    cardIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  },
  { timestamps: true }
);
supportConversationSchema.index({ status: 1, lastMessageAt: -1 });
supportConversationSchema.index({ assignedTo: 1, status: 1 });
// Live support: the inbox sort (unread first, newest) within a status, the unread count, urgent/priority counts
// and the "waiting 15+ min" count all run on every agent refresh.
supportConversationSchema.index({ status: 1, unreadByAdmin: -1, lastMessageAt: -1 });
supportConversationSchema.index({ unreadByAdmin: 1 }, { partialFilterExpression: { unreadByAdmin: { $gt: 0 } } });
supportConversationSchema.index({ status: 1, priority: 1 });
supportConversationSchema.index({ status: 1, waitingSince: 1 });

// Saved replies agents can insert with one click ("/" shortcut in the inbox).
const cannedReplySchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 80 },
    text: { type: String, required: true, trim: true, maxlength: 2000 },
    category: { type: String, default: "general", trim: true, maxlength: 40 },
    createdBy: { type: String, default: "" },
  },
  { timestamps: true }
);

module.exports = {
  SupportMessage: mongoose.model("SupportMessage", supportMessageSchema),
  SupportConversation: mongoose.model("SupportConversation", supportConversationSchema),
  CannedReply: mongoose.model("CannedReply", cannedReplySchema),
};
