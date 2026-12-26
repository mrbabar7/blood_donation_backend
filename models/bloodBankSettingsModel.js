const mongoose = require("mongoose");

// Time limits of the new Blood Bank that someone changed. What isn't here has its starting
// value (services/bloodBank/settings.js). One record for the platform, one per bank and one
// per branch.
const settingsSchema = new mongoose.Schema(
  {
    // "platform", "organization:<id>" or "branch:<id>"
    _id: { type: String, required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, default: null },
    branchId: { type: mongoose.Schema.Types.ObjectId, default: null },
    values: { type: Map, of: Number, default: {} },
    // Platform only: the range banks may choose from, { key: { min, max } }.
    ranges: { type: mongoose.Schema.Types.Mixed, default: {} },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { timestamps: true, autoIndex: false, autoCreate: false, minimize: false, collection: "blood_bank_settings" },
);

module.exports = mongoose.model("BloodBankSettings", settingsSchema);
