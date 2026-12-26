const mongoose = require("mongoose");

// A conversation between a person and a verified organization about one thing they
// share: a blood reservation, an ambulance trip or a hospital request (the "context").
// There is exactly one conversation per context. Who may read or write is never stored
// here: it is worked out from the context and the organization's memberships on every
// call (services/chat/contexts.js), so a staff member who leaves or changes role loses
// access at once.
//
// Donor and seeker conversations keep their own proven storage (messageModel.js, one
// thread per blood request); the inbox lists both kinds side by side.
const KINDS = ["bloodbank_reservation", "bloodbank_request", "ambulance_trip", "hospital_request"];

const conversationSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: KINDS, required: true },
    refId: { type: mongoose.Schema.Types.ObjectId, required: true },
    // The person (requester) and the organization side.
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationBranch", required: true },
    organizationType: { type: String, enum: ["bloodbank", "ambulance", "hospital"], required: true },
    // A short title of the context for lists ("O+ blood, 2 units", "ICU bed").
    title: { type: String, default: "" },
    lastMessageAt: { type: Date, default: null },
    lastMessage: {
      text: { type: String, default: "" },
      type: { type: String, default: "" },
      side: { type: String, default: "" },
    },
    // Unread counts and read marks for each side. The organization side is shared by
    // its staff: one person reading it reads it for the team, like a shared inbox.
    userUnread: { type: Number, default: 0 },
    orgUnread: { type: Number, default: 0 },
    userReadAt: { type: Date, default: null },
    orgReadAt: { type: Date, default: null },
    orgReadByName: { type: String, default: "" },
    // Someone on that side read it in the last moments (their screen is open): no push.
    userActiveUntil: { type: Date, default: null },
    orgActiveUntil: { type: Date, default: null },
    // When that side was last notified, so a burst of messages sends one notification.
    userNotifiedAt: { type: Date, default: null },
    orgNotifiedAt: { type: Date, default: null },
    // Closed by the platform team after a report.
    closedByAdmin: { type: Boolean, default: false },
    closedReason: { type: String, default: "" },
    messageCount: { type: Number, default: 0 },
  },
  { timestamps: true },
);

conversationSchema.index({ kind: 1, refId: 1 }, { unique: true });
conversationSchema.index({ userId: 1, lastMessageAt: -1 });
conversationSchema.index({ organizationId: 1, branchId: 1, lastMessageAt: -1 });

module.exports = mongoose.model("Conversation", conversationSchema);
module.exports.KINDS = KINDS;
