const mongoose = require("mongoose");

const HospitalSchema = new mongoose.Schema({
  formType: {
    type: String,
    default: "Hospital",
  },
  name: {
    type: String,
    required: [true, "Hospital name is required"],
    trim: true,
  },
  email: {
    type: String,
    // The older form always sets it from the account (controllers/emergency/hospital.js)
    // and uses it as the owner key. Listings of verified hospitals have none.
    default: "",
    lowercase: true,
    trim: true,
  },
  orgType: {
    type: String,
    required: true,
    enum: ["Private", "Government", "Semi-Government", "Trust / Charitable"],
  },
  timing: {
    type: String,
    required: [true, "Operating hours / timing are required"],
    default: "24/7 Service Available",
  },
  operatingDays: {
    type: [String],
    required: [true, "Operating days are required"],
    default: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
  },
  phone: {
    type: String,
    required: false,
    default: "",
  },
  category: {
    type: [String],
    required: [true, "At least one category or specialty is required"],
  },
  website: {
    type: String,
    default: "",
    trim: true,
  },
  address: {
    type: String,
    required: [true, "Address is required"],
    trim: true,
  },
  // Normalized address (Province + City + Full Address). `address` above stays as
  // the composed display string ("Street, City, Province") so older clients and
  // search keep working. Coordinates live in `location` below, not here.
  // Legacy records only have `address`; migrate with scripts/migrateDirectoryRefactor.js.
  addressDetails: {
    province: { type: String, trim: true, default: "" },
    city: { type: String, trim: true, default: "" },
    fullAddress: { type: String, trim: true, default: "" },
    source: { type: String, enum: ["manual", "gps", "legacy"], default: "manual" },
  },
  // Base64 data-URI image uploaded from the registration form.
  image: { type: String, default: "" },
  isVerified: { type: Boolean, default: false },
  // Admin suspension (dashboard > Directories). Suspending ALSO sets isVerified=false, so every public
  // discovery query (which filters isVerified:true) hides it with no consumer-side change.
  isSuspended: { type: Boolean, default: false },
  suspendReason: { type: String, default: "" },
  suspendedAt: { type: Date, default: null },

  // Base location of the facility (device GPS captured on the registration
  // form, or geocoded from the address). Powers real "distance" + "Nearest".
  location: {
    latitude: { type: Number, default: null },
    longitude: { type: Number, default: null },
  },
  // Structured opening hours, in minutes after midnight local time. The free
  // text `timing` stays for display; these make "Open now" exact.
  open24h: { type: Boolean, default: false },
  openMinutes: { type: Number, default: null, min: 0, max: 1439 },
  closeMinutes: { type: Number, default: null, min: 0, max: 1439 },
  createdAt: {
    type: Date,
    default: Date.now,
  },
  // Set when the listing belongs to a verified hospital (Other Services); older listings
  // have none and stay as call-or-visit entries.
  organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", default: null },
  branchId: { type: mongoose.Schema.Types.ObjectId, default: null },
  // What the public search filters on, kept current by services/organizations/hospitalCare.js.
  departmentKeys: { type: [String], default: [] },
  serviceKeys: { type: [String], default: [] },
  // Services currently taking requests in the app.
  requestableServiceKeys: { type: [String], default: [] },
  bedsFree: { type: mongoose.Schema.Types.Mixed, default: {} },
  availabilityUpdatedAt: { type: Date, default: null },
});

HospitalSchema.index({ branchId: 1 }, { unique: true, partialFilterExpression: { branchId: { $type: "objectId" } } });

// Matches HospitalDiscovery.js's find({ isVerified: true }).sort({ createdAt: -1 }).
HospitalSchema.index({ isVerified: 1, createdAt: -1 });
HospitalSchema.index({ isVerified: 1, createdAt: -1, _id: -1 }); // paginated listing (cursor tie-breaker)

module.exports = mongoose.model("Hospital", HospitalSchema);
