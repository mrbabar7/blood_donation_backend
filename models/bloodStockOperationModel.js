const mongoose = require("mongoose");

// One line per action in a branch's stock history ("10 bags received"), written in the same
// transaction as the bags it changed.
const TYPES = [
  "received", "cleared", "back_to_testing", "discarded", "expired", "transfer_out", "transfer_in",
  "held", "hold_changed", "hold_extended", "hold_released", "issued",
];

const operationSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, required: true },
    type: { type: String, enum: TYPES, required: true },
    // Bags the action was about, and bag history entries it wrote (the daily check compares).
    units: { type: Number, required: true, min: 0 },
    changes: { type: Number, required: true, min: 0 },
    // Empty when an action covers several (expired bags).
    bloodGroup: { type: String, default: "" },
    component: { type: String, default: "" },
    batchId: { type: mongoose.Schema.Types.ObjectId, default: null },
    holdId: { type: mongoose.Schema.Types.ObjectId, default: null },
    otherBranchId: { type: mongoose.Schema.Types.ObjectId, default: null },
    reason: { type: String, default: "" },
    note: { type: String, default: "", maxlength: 300 },
    actorType: { type: String, enum: ["user", "system"], required: true },
    actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
    actorName: { type: String, default: "", maxlength: 120 },
    at: { type: Date, required: true },
  },
  { timestamps: false, autoIndex: false, autoCreate: false, collection: "blood_stock_operations" },
);

operationSchema.index({ branchId: 1, at: -1, _id: -1 });
operationSchema.index({ branchId: 1, _id: 1 }); // the daily check
operationSchema.index({ organizationId: 1, at: 1 }); // the platform's reports

module.exports = mongoose.model("BloodStockOperation", operationSchema);
module.exports.TYPES = TYPES;
