const mongoose = require("mongoose");

// Every change to a branch's blood stock (F6): received, issued, discarded, expired,
// counted (a correction after a physical count), or moved between branches.
const MOVEMENT_TYPES = ["received", "issued", "discarded", "expired", "counted", "transfer_out", "transfer_in"];
const DISCARD_REASONS = ["expired", "damaged", "failed_screening", "temperature", "recalled", "other"];

const movementSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationBranch", required: true },
    lotId: { type: mongoose.Schema.Types.ObjectId, ref: "InventoryLot", required: true },
    type: { type: String, enum: MOVEMENT_TYPES, required: true },
    bloodGroup: { type: String, required: true },
    component: { type: String, required: true },
    // Signed: received +, issued -, and so on.
    units: { type: Number, required: true },
    reason: { type: String, default: "" },
    note: { type: String, default: "", maxlength: 300 },
    relatedBranchId: { type: mongoose.Schema.Types.ObjectId, default: null },
    reservationId: { type: mongoose.Schema.Types.ObjectId, default: null },
    actorType: { type: String, enum: ["user", "system"], default: "user" },
    actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
    actorName: { type: String, default: "" },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

movementSchema.index({ organizationId: 1, branchId: 1, createdAt: -1, _id: -1 });
movementSchema.index({ lotId: 1, createdAt: 1 });

module.exports = mongoose.model("InventoryMovement", movementSchema);
module.exports.MOVEMENT_TYPES = MOVEMENT_TYPES;
module.exports.DISCARD_REASONS = DISCARD_REASONS;
