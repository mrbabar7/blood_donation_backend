const mongoose = require("mongoose");

// An ambulance of a verified ambulance service, kept at one of its stations (branches).
// A vehicle can be sent on a trip only when the platform has checked its Rescue 1122
// registration (verification "verified"), that registration hasn't expired, and it is
// available. `status` changes to on_trip only through dispatch (services/organizations/trips.js).
const KINDS = ["bls", "als", "patient_transport"];
const EQUIPMENT = ["oxygen", "stretcher", "first_aid", "defibrillator", "ventilator", "suction", "monitor", "wheelchair", "incubator"];
const STATUSES = ["available", "on_trip", "off_duty", "maintenance"];
const VERIFICATION = ["unverified", "verified", "rejected"];

const vehicleSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationBranch", required: true },
    // Number plate, uppercase letters and digits only ("LES-1234" is stored "LES1234").
    plate: { type: String, required: true, maxlength: 15 },
    plateDisplay: { type: String, required: true, maxlength: 20 },
    kind: { type: String, enum: KINDS, required: true },
    make: { type: String, default: "", maxlength: 40 },
    model: { type: String, default: "", maxlength: 40 },
    year: { type: Number, default: null, min: 1980, max: 2100 },
    equipment: { type: [{ type: String, enum: EQUIPMENT }], default: [] },
    // Registration with the Punjab Emergency Service (Rescue 1122).
    registration: {
      number: { type: String, required: true, maxlength: 40 },
      expiryDate: { type: String, required: true }, // YYYY-MM-DD
    },
    verification: {
      status: { type: String, enum: VERIFICATION, default: "unverified" },
      method: { type: String, default: "" },
      note: { type: String, default: "", maxlength: 300 },
      by: { type: mongoose.Schema.Types.ObjectId, default: null },
      at: { type: Date, default: null },
    },
    status: { type: String, enum: STATUSES, default: "off_duty" },
    currentTripId: { type: mongoose.Schema.Types.ObjectId, default: null },
    retiredAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    revision: { type: Number, default: 0 },
  },
  { timestamps: true },
);

// A plate belongs to one vehicle on the platform while it is in service.
vehicleSchema.index({ plate: 1 }, { unique: true, partialFilterExpression: { retiredAt: null } });
vehicleSchema.index({ organizationId: 1, branchId: 1, retiredAt: 1 });
vehicleSchema.index({ "verification.status": 1, createdAt: 1 });

module.exports = mongoose.model("AmbulanceVehicle", vehicleSchema);
module.exports.KINDS = KINDS;
module.exports.EQUIPMENT = EQUIPMENT;
module.exports.STATUSES = STATUSES;
module.exports.VERIFICATION = VERIFICATION;
