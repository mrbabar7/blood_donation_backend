const mongoose = require("mongoose");

// Repeat protection for the new Blood Bank: each action a person takes carries a key. The key
// and the answer are saved in the same transaction as the action itself, so a double tap or
// a retry after a lost reply gets the first answer and changes nothing. (The Request
// Lifecycle has its own store, idempotencyKeyModel, which is saved around the action.)
const keySchema = new mongoose.Schema(
  {
    actorId: { type: mongoose.Schema.Types.ObjectId, required: true },
    key: { type: String, required: true, maxlength: 128 },
    // What was asked, as a hash: the same key with other details is refused.
    fingerprint: { type: String, required: true },
    result: { type: mongoose.Schema.Types.Mixed, default: null },
    createdAt: { type: Date, required: true },
  },
  { timestamps: false, autoIndex: false, autoCreate: false, minimize: false, collection: "blood_action_keys" },
);

keySchema.index({ actorId: 1, key: 1 }, { unique: true });
keySchema.index({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600 });

module.exports = mongoose.model("BloodActionKey", keySchema);
