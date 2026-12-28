const mongoose = require("mongoose");

// One waiting code per account and purpose. Only a keyed hash of the code is stored.
const emailCodeSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    purpose: { type: String, enum: ["verify", "reset", "emailChange"], required: true },
    // The address the code was sent to: a code never works for another address.
    email: { type: String, required: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

emailCodeSchema.index({ userId: 1, purpose: 1 }, { unique: true });
emailCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("EmailCode", emailCodeSchema);
