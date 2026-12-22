const mongoose = require("mongoose");
const cat = require("../services/organizations/hospitalCatalogue");

// A department at one branch of a verified hospital, with the services it offers and how
// available each one is now. Services are embedded: a department has a handful, they are
// always read together and changed under the department's revision.
const serviceSchema = new mongoose.Schema(
  {
    key: { type: String, enum: Object.keys(cat.SERVICES), required: true },
    // Only for key "other".
    name: { type: String, default: "", maxlength: 60 },
    mode: { type: String, enum: cat.MODES, default: "appointment" },
    description: { type: String, default: "", maxlength: 300 },
    feeMin: { type: Number, default: null, min: 0, max: 10000000 },
    feeMax: { type: Number, default: null, min: 0, max: 10000000 },
    needsReferral: { type: Boolean, default: false },
    // Whether patients can ask for it in the app. Off keeps it listed, call only.
    accepting: { type: Boolean, default: true },
    availability: { type: String, enum: cat.AVAILABILITY, default: "available" },
    availabilityNote: { type: String, default: "", maxlength: 120 },
    availabilityAt: { type: Date, default: null },
    removedAt: { type: Date, default: null },
  },
  { _id: true },
);

const departmentSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationBranch", required: true },
    key: { type: String, enum: Object.keys(cat.DEPARTMENTS), required: true },
    // Display name for key "other"; the catalogue name otherwise.
    name: { type: String, default: "", maxlength: 60 },
    // Lower-case name that makes a department unique at a branch ("other" ones by name).
    slug: { type: String, required: true },
    phone: { type: String, default: "", maxlength: 20 },
    headName: { type: String, default: "", maxlength: 60 },
    hours: { type: String, default: "", maxlength: 80 },
    services: { type: [serviceSchema], default: [] },
    // True until the department is removed. Kept apart for the unique index.
    current: { type: Boolean, default: true },
    removedAt: { type: Date, default: null },
    revision: { type: Number, default: 0 },
  },
  { timestamps: true },
);

departmentSchema.index({ branchId: 1, slug: 1 }, { unique: true, partialFilterExpression: { current: true } });
departmentSchema.index({ organizationId: 1, branchId: 1, current: 1 });

module.exports = mongoose.model("HospitalDepartment", departmentSchema);
