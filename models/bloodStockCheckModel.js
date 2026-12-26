const mongoose = require("mongoose");

// The latest daily check of a branch: does the history of every bag agree with the stock?
const checkSchema = new mongoose.Schema(
  {
    branchId: { type: mongoose.Schema.Types.ObjectId, required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, required: true },
    // Pakistan date of the run; also stops two servers from doing the same daily run.
    day: { type: String, required: true },
    checkedAt: { type: Date, default: null },
    units: { type: Number, default: 0 },
    problemCount: { type: Number, default: 0 },
    // The first ones found, for whoever looks into it.
    problems: { type: [mongoose.Schema.Types.Mixed], default: [] },
  },
  { timestamps: false, autoIndex: false, autoCreate: false, collection: "blood_stock_checks" },
);

checkSchema.index({ branchId: 1 }, { unique: true });

module.exports = mongoose.model("BloodStockCheck", checkSchema);
