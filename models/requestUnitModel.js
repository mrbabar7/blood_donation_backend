// A Unit of a new-engine request (Phase 1). A Simple request has exactly one Unit
// (RL-03); Units are independent. The Unit records its current card and every
// earlier attempt, so Find Another Donor and Add Another Donor keep history.
const mongoose = require("mongoose");

const requestUnitSchema = new mongoose.Schema(
  {
    requestId: { type: mongoose.Schema.Types.ObjectId, ref: "BloodRequest", required: true },
    index: { type: Number, default: 0 },
    state: { type: String, enum: ["open", "in_progress", "filled", "removed"], default: "open" },
    // The card that currently holds the Unit past Choose (one at a time, RL-04).
    committedCardId: { type: mongoose.Schema.Types.ObjectId, ref: "DonationRequest", default: null },
    attemptCardIds: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: "DonationRequest" }], default: [] },
    filledAt: { type: Date, default: null },
    removedAt: { type: Date, default: null },
    // Streak: the guided replacement offer after a card ends without donation (12h, Q-STK-16 a)
    offerUntil: { type: Date, default: null },
    version: { type: Number, default: 0 },
  },
  { timestamps: true },
);

requestUnitSchema.index({ requestId: 1, index: 1 }, { unique: true });

module.exports = mongoose.model("RequestUnit", requestUnitSchema);
