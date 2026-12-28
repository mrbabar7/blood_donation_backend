const mongoose = require("mongoose");

// One document per call attempt between two users of a blood request. The state machine
// that changes it is services/callStateService.js; the Calls screen reads it through
// services/callHistory.js. Support calls have their own model (supportCallModel.js).
const callSchema = new mongoose.Schema(
  {
    requestId: { type: mongoose.Schema.Types.ObjectId, ref: "DonationRequest", required: true, index: true },
    callerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    calleeId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    status: {
      type: String,
      enum: ["ringing", "accepted", "rejected", "missed", "busy", "failed", "completed"],
      default: "ringing",
    },
    // Both people while the call is ringing or accepted; removed when it ends. A unique
    // index over it means nobody can be in two calls, whatever arrives at the same moment.
    liveUsers: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
    // The signed-in device on each side. Only these two may exchange call audio signalling.
    callerSessionId: { type: String },
    calleeSessionId: { type: String },
    // Chosen by the caller's app for one press of the call button, so a repeated request
    // (weak connection) never starts a second call.
    clientKey: { type: String },
    startedAt: { type: Date, default: Date.now },
    // End of the ring window. Past it the call can no longer be answered.
    expiresAt: { type: Date },
    // First time a device of the callee said that it is ringing.
    ringingAt: { type: Date },
    answeredAt: { type: Date },
    // Audio is really flowing. The duration counts from here, not from the tap on Accept.
    connectedAt: { type: Date },
    endedAt: { type: Date },
    durationSeconds: { type: Number, default: 0 },
    // expired | caller_cancelled | caller_lost | superseded | declined | busy | ended |
    // not_connected | connection_lost
    endReason: { type: String },
    // The callee has not seen this missed call yet. Removed when they open the call history
    // or dismiss the notification; the number in the notification counts exactly these.
    missedUnseen: { type: Boolean },
    // Users who removed this call from THEIR OWN history. Never a hard delete.
    deletedFor: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  },
  { timestamps: true },
);

// History pages: each side of the caller-OR-callee query walks its own index in
// (createdAt, _id) order.
callSchema.index({ callerId: 1, createdAt: -1 });
callSchema.index({ calleeId: 1, createdAt: -1 });
callSchema.index({ callerId: 1, createdAt: -1, _id: -1 });
callSchema.index({ calleeId: 1, createdAt: -1, _id: -1 });
callSchema.index({ status: 1, expiresAt: 1 });
callSchema.index(
  { liveUsers: 1 },
  { unique: true, partialFilterExpression: { liveUsers: { $exists: true } }, name: "one_live_call_per_user" },
);
callSchema.index(
  { callerId: 1, clientKey: 1 },
  { unique: true, partialFilterExpression: { clientKey: { $exists: true } }, name: "one_call_per_press" },
);
callSchema.index(
  { calleeId: 1, endedAt: 1 },
  { partialFilterExpression: { missedUnseen: true }, name: "unseen_missed_calls" },
);

module.exports = mongoose.model("Call", callSchema);
