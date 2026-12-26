const mongoose = require("mongoose");
const { BLOOD_GROUPS, COMPONENTS } = require("./bloodBatchModel");

// Bags set aside for one blood request. A request has at most one active hold (unique
// index), and a hold ends once: handed over (issued) or released.
const STATES = ["active", "issued", "released"];

const holdSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, required: true },
    requestId: { type: mongoose.Schema.Types.ObjectId, required: true },
    bloodGroup: { type: String, enum: BLOOD_GROUPS, required: true },
    component: { type: String, enum: COMPONENTS, required: true },
    state: { type: String, enum: STATES, default: "active" },
    // Bags in the hold now, or when it ended.
    units: { type: Number, required: true, min: 1 },
    // The deadline people see, and the moment the bags are really let go (deadline plus any
    // extra time). No bag may expire before closesAt.
    until: { type: Date, required: true },
    closesAt: { type: Date, required: true },
    issuedUnits: { type: Number, default: 0 },
    endedAt: { type: Date, default: null },
    endReason: { type: String, default: "" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    revision: { type: Number, default: 0 },
  },
  { timestamps: true, autoIndex: false, autoCreate: false, collection: "blood_holds" },
);

holdSchema.index({ requestId: 1 }, { unique: true, partialFilterExpression: { state: "active" }, name: "one_active_hold_per_request" });
holdSchema.index({ branchId: 1, state: 1, _id: 1 });
holdSchema.index({ state: 1, closesAt: 1 });

module.exports = mongoose.model("BloodHold", holdSchema);
module.exports.STATES = STATES;
