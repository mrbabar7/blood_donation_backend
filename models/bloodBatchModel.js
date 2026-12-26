const mongoose = require("mongoose");

// New Blood Bank stock: a batch is a group of bags that arrived together and share a blood
// group, component and expiry. It never stores how many are left: that is always counted
// from the bags themselves (bloodUnitModel), so the two can't drift apart.
//
// The new stock collections are created only when the new Blood Bank is switched on
// (services/bloodBank/switch.js), so merging this code changes no database.
const BLOOD_GROUPS = ["O+", "O-", "A+", "A-", "B+", "B-", "AB+", "AB-"];
const COMPONENTS = ["whole_blood", "red_cells", "platelets", "plasma", "cryo"];
const SOURCES = ["donation", "other_bank", "transfer_in", "other"];

const batchSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, required: true },
    bloodGroup: { type: String, enum: BLOOD_GROUPS, required: true },
    component: { type: String, enum: COMPONENTS, required: true },
    // How many bags were entered. Never changes: every one of them stays on record.
    unitsReceived: { type: Number, required: true, min: 1 },
    collectedOn: { type: String, required: true }, // YYYY-MM-DD
    expiresOn: { type: String, required: true }, // YYYY-MM-DD, from the bag label
    expiresTime: { type: String, default: "" }, // HH:mm, when the label gives one
    // The moment these bags stop being usable (services/bloodBank/rules.js, expiryMoment).
    expiresAt: { type: Date, required: true },
    reference: { type: String, default: "", maxlength: 60 },
    source: { type: String, enum: SOURCES, required: true },
    sourceName: { type: String, default: "", maxlength: 120 },
    note: { type: String, default: "", maxlength: 300 },
    // For bags moved here from another branch: the batch they came from.
    originBatchId: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, required: true },
  },
  { timestamps: true, autoIndex: false, autoCreate: false, collection: "blood_batches" },
);

batchSchema.index({ branchId: 1, createdAt: -1, _id: -1 });
batchSchema.index({ branchId: 1, _id: 1 }); // the daily check

module.exports = mongoose.model("BloodBatch", batchSchema);
module.exports.BLOOD_GROUPS = BLOOD_GROUPS;
module.exports.COMPONENTS = COMPONENTS;
module.exports.SOURCES = SOURCES;
