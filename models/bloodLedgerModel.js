const mongoose = require("mongoose");

// The history of every bag: one entry per change, numbered per bag (unique), never edited
// or removed. The daily check (services/bloodBank/reconcile.js) replays it.
const ledgerSchema = new mongoose.Schema(
  {
    unitId: { type: mongoose.Schema.Types.ObjectId, required: true },
    seq: { type: Number, required: true, min: 0 },
    // The action this belongs to; one action can change many bags.
    operationId: { type: mongoose.Schema.Types.ObjectId, required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, required: true },
    batchId: { type: mongoose.Schema.Types.ObjectId, required: true },
    from: { type: String, default: null }, // null: the bag was entered
    to: { type: String, required: true },
    holdId: { type: mongoose.Schema.Types.ObjectId, default: null },
    reason: { type: String, default: "" },
    note: { type: String, default: "", maxlength: 300 },
    actorType: { type: String, enum: ["user", "system"], required: true },
    actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
    actorName: { type: String, default: "", maxlength: 120 },
    at: { type: Date, required: true },
  },
  { timestamps: false, autoIndex: false, autoCreate: false, collection: "blood_ledger" },
);

ledgerSchema.index({ unitId: 1, seq: 1 }, { unique: true });
ledgerSchema.index({ operationId: 1 });

const refuse = function () {
  throw new Error("Blood bag history can only be added to.");
};
for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "findOneAndReplace", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"]) {
  ledgerSchema.pre(op, refuse);
}
ledgerSchema.pre("updateOne", { document: true, query: false }, refuse);
ledgerSchema.pre("deleteOne", { document: true, query: false }, refuse);
ledgerSchema.pre("save", function () {
  if (!this.isNew) refuse();
});

module.exports = mongoose.model("BloodLedger", ledgerSchema);
