const mongoose = require("mongoose");
const { COMPONENTS } = require("./bloodBatchModel");

// What one blood bank branch offers (new Blood Bank). `_id` is the branch. Address, hours,
// phone and licence stay on the branch itself, which every kind of organization has.
// Created when the branch is approved, together with the approval.
const profileSchema = new mongoose.Schema(
  {
    _id: { type: mongoose.Schema.Types.ObjectId, required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, required: true },
    components: { type: [{ type: String, enum: COMPONENTS }], default: [] },
    facilities: { type: [String], default: [] },
    hospitalBased: { type: Boolean, default: null },
    parentHospital: { type: String, default: "" },
    email: { type: String, default: "" },
    website: { type: String, default: "" },
    secondPhone: { type: String, default: "" },
    // Given with the licence and seen by the reviewer, so only a reviewed change replaces them.
    licenceKind: { type: String, default: "" },
    doctor: { fullName: { type: String, default: "" }, pmdcNumber: { type: String, default: "" } },
  },
  { timestamps: true, autoIndex: false, autoCreate: false, collection: "blood_bank_profiles" },
);

profileSchema.index({ organizationId: 1 });

module.exports = mongoose.model("BloodBankProfile", profileSchema);
