// How many blood requests a user sent to donors in the last hour, one document per
// user, so every device, session and server shares the same count. Rules:
// services/requestLifecycle/sendLimit.js. Holds no request data; removed on its own.
const mongoose = require("mongoose");

const sendLimitSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  // One entry per donor contacted; `token` lets a request that was not sent give its place back
  sends: { type: [new mongoose.Schema({ at: Date, token: String }, { _id: false })], default: [] },
  // Set when a send was refused: when to tell the user they can send again
  notifyAt: { type: Date, default: null },
  expiresAt: { type: Date, default: null },
});

sendLimitSchema.index({ userId: 1 }, { unique: true });
sendLimitSchema.index({ notifyAt: 1 }, { partialFilterExpression: { notifyAt: { $type: "date" } } });
sendLimitSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("SendLimit", sendLimitSchema);
