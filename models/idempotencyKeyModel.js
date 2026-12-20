// Replay store for mutating new-engine calls (Q-SYS-2). A repeated call with the
// same Idempotency-Key from the same user gets the first answer again and changes
// nothing. Records expire after 48 hours (they hold no request history).
const mongoose = require("mongoose");

const idempotencyKeySchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  key: { type: String, required: true, maxlength: 128 },
  route: { type: String, required: true },
  // "pending" while the first call runs; then the stored answer.
  state: { type: String, enum: ["pending", "done"], default: "pending" },
  statusCode: { type: Number, default: null },
  body: { type: mongoose.Schema.Types.Mixed, default: null },
  createdAt: { type: Date, default: Date.now },
});

idempotencyKeySchema.index({ userId: 1, key: 1 }, { unique: true });
idempotencyKeySchema.index({ createdAt: 1 }, { expireAfterSeconds: 48 * 3600 });

module.exports = mongoose.model("IdempotencyKey", idempotencyKeySchema);
