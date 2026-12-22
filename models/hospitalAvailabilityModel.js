const mongoose = require("mongoose");
const cat = require("../services/organizations/hospitalCatalogue");

// Beds at one branch of a verified hospital: how many of each type it has and how many
// are free now, as last reported by its staff. One record per branch.
const bedSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: Object.keys(cat.BEDS), required: true },
    total: { type: Number, min: 0, max: 5000, required: true },
    free: { type: Number, min: 0, max: 5000, required: true },
  },
  { _id: false },
);

const availabilitySchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationBranch", required: true, unique: true },
    beds: { type: [bedSchema], default: [] },
    note: { type: String, default: "", maxlength: 200 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    updatedByName: { type: String, default: "" },
    reportedAt: { type: Date, default: null },
    revision: { type: Number, default: 0 },
  },
  { timestamps: true },
);

module.exports = mongoose.model("HospitalAvailability", availabilitySchema);
