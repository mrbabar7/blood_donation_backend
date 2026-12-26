const mongoose = require("mongoose");
const { BLOOD_GROUPS, COMPONENTS } = require("./bloodBatchModel");

// One bag of blood. It has one state and room for one hold, so a bag can't be promised to
// two people. It is changed only by services/bloodBank/stock.js, inside a transaction that
// also writes the bag's history (bloodLedgerModel).
//
//   testing      received, not cleared for use yet
//   free         cleared, and can be held for a request
//   held         set aside for one request (holdId)
//   issued, expired, discarded, transferred: final. A bag moved to another branch ends here
//   as "transferred" and continues there as a new record that points back to it.
const STATES = ["testing", "free", "held", "issued", "expired", "discarded", "transferred"];
const FINAL_STATES = ["issued", "expired", "discarded", "transferred"];

const unitSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, required: true },
    batchId: { type: mongoose.Schema.Types.ObjectId, required: true },
    // Position in its batch: "bag 3 of 10".
    number: { type: Number, required: true, min: 1 },
    // The number printed on the bag, when staff enter it.
    bagNumber: { type: String, default: "" },
    // Component and bag number while this record owns the number (unique in the bank). One
    // donation number can be on a red cell bag and a plasma bag, so the component is part.
    bagKey: { type: String },
    bloodGroup: { type: String, enum: BLOOD_GROUPS, required: true },
    component: { type: String, enum: COMPONENTS, required: true },
    expiresAt: { type: Date, required: true },
    state: { type: String, enum: STATES, required: true },
    stateAt: { type: Date, required: true },
    reason: { type: String, default: "" },
    holdId: { type: mongoose.Schema.Types.ObjectId, default: null },
    originUnitId: { type: mongoose.Schema.Types.ObjectId, default: null },
    // Goes up by one with every change; the history entry of the change has the same number.
    seq: { type: Number, required: true, min: 0 },
  },
  { timestamps: false, autoIndex: false, autoCreate: false, collection: "blood_units" },
);

unitSchema.index({ branchId: 1, state: 1, bloodGroup: 1, component: 1, expiresAt: 1, _id: 1 });
unitSchema.index({ branchId: 1, _id: 1 }); // the daily check
unitSchema.index({ batchId: 1, number: 1 }, { unique: true });
unitSchema.index({ holdId: 1 }, { partialFilterExpression: { holdId: { $type: "objectId" } } });
unitSchema.index({ state: 1, expiresAt: 1 });
unitSchema.index({ organizationId: 1, bagKey: 1 }, { unique: true, partialFilterExpression: { bagKey: { $type: "string" } } });

// Enforced by the database itself: a bag has a hold exactly while it is held.
const VALIDATOR = {
  $expr: { $eq: [{ $eq: ["$state", "held"] }, { $eq: [{ $type: "$holdId" }, "objectId"] }] },
};

module.exports = mongoose.model("BloodUnit", unitSchema);
module.exports.STATES = STATES;
module.exports.FINAL_STATES = FINAL_STATES;
module.exports.VALIDATOR = VALIDATOR;
