const mongoose = require("mongoose");

// Blood stock of a verified organization's branch, one record per batch of units of the
// same blood group and component with the same expiry (F6). `units` is what is left.
// Every change is recorded as an inventory movement.
const COMPONENTS = ["whole_blood", "red_cells", "platelets", "plasma", "cryo"];
const BLOOD_GROUPS = ["O+", "O-", "A+", "A-", "B+", "B-", "AB+", "AB-"];
const LOT_STATUSES = ["available", "depleted", "expired", "discarded"];
const SOURCES = ["donation", "transfer_in", "other_bank", "other"];

const lotSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationBranch", required: true },
    bloodGroup: { type: String, enum: BLOOD_GROUPS, required: true },
    component: { type: String, enum: COMPONENTS, required: true },
    units: { type: Number, required: true, min: 0, max: 1000 },
    initialUnits: { type: Number, required: true, min: 1, max: 1000 },
    collectedOn: { type: String, required: true }, // YYYY-MM-DD
    expiresOn: { type: String, required: true }, // YYYY-MM-DD; unusable from this day on
    reference: { type: String, default: "", maxlength: 60 },
    source: { type: String, enum: SOURCES, default: "donation" },
    status: { type: String, enum: LOT_STATUSES, default: "available" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    revision: { type: Number, default: 0 },
  },
  { timestamps: true },
);

lotSchema.index({ organizationId: 1, branchId: 1, status: 1, expiresOn: 1 });
lotSchema.index({ status: 1, expiresOn: 1 });
// A bag or batch reference is unique within a branch while units remain.
lotSchema.index(
  { branchId: 1, reference: 1 },
  { unique: true, partialFilterExpression: { status: "available", reference: { $gt: "" } } },
);

module.exports = mongoose.model("InventoryLot", lotSchema);
module.exports.COMPONENTS = COMPONENTS;
module.exports.BLOOD_GROUPS = BLOOD_GROUPS;
module.exports.LOT_STATUSES = LOT_STATUSES;
module.exports.SOURCES = SOURCES;
