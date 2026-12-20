const mongoose = require("mongoose");

const notificationSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  message: { type: String, required: true },
  link: { type: String, default: "" }, // Web fallback link
  data: { type: Object, default: {} }, // Mobile navigation payload { screen: 'RequestDetails', params: { requestId: '123' } }
  isRead: { type: Boolean, default: false },
  // When it was first marked read (tap, opening the request, or acting on it).
  readAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
  // New Request Lifecycle (Phase 1, blocker TB-6). Optional, so every existing
  // notification stays valid. `eventKey` makes a lifecycle notification exactly-once
  // per recipient (D-55 C, Q-SYS-2); `category: "lifecycle"` is always recorded In-App.
  eventKey: { type: String, default: undefined },
  title: { type: String, default: undefined },
  category: { type: String, default: undefined },
});

// Matches notificationController.js's Notification.find({ userId })
// .sort({ createdAt: -1 }).limit(30) exactly — every app open/poll hits
// this, so it's one of the highest-frequency queries in the whole app.
notificationSchema.index({ userId: 1, createdAt: -1 });
// Paginated inbox (?limit=&cursor=): newest first with an _id tie-breaker.
notificationSchema.index({ userId: 1, createdAt: -1, _id: -1 });
// The unread total returned with the first page, and "mark all read".
notificationSchema.index({ userId: 1, isRead: 1 });
// Powers "mark every unread notification for this request as read".
notificationSchema.index({ userId: 1, "data.requestId": 1, isRead: 1 });
// Exactly-once lifecycle notifications: one row per (recipient, event key).
notificationSchema.index(
  { userId: 1, eventKey: 1 },
  { unique: true, partialFilterExpression: { eventKey: { $type: "string" } } },
);

module.exports = mongoose.model("Notification", notificationSchema);
