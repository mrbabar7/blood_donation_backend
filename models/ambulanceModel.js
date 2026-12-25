const mongoose = require("mongoose");

const AmbulanceSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    name: { type: String, required: true, trim: true },
    orgType: { type: String, required: true },
    timing: { type: String, required: true }, // e.g., "09:00 AM - 05:00 PM"
    phone: { type: String, required: true },
    category: { type: [String], required: true },
    operatingDays: { type: [String], required: true },
    website: { type: String, default: "" },
    address: { type: String, required: true },
    // Normalized address (Province + City + Full Address). `address` above stays as
    // the composed display string ("Street, City, Province") so the
    // search keeps working. Coordinates live in `location` below, not here.
    addressDetails: {
      province: { type: String, trim: true, default: "" },
      city: { type: String, trim: true, default: "" },
      fullAddress: { type: String, trim: true, default: "" },
      source: { type: String, enum: ["manual", "gps"], default: "manual" },
    },
    // Base64 data-URI image uploaded from the registration form (no S3/multer setup in this project, so store inline).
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

    // The verified ambulance service and station (branch) behind the listing.
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", default: null },
    branchId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { timestamps: true },
);
AmbulanceSchema.index({ branchId: 1 }, { unique: true, partialFilterExpression: { branchId: { $type: "objectId" } } });

// Matches AmbulanceDiscover.js's find({ isVerified: true }).sort({ createdAt: -1 }).
AmbulanceSchema.index({ isVerified: 1, createdAt: -1 });
AmbulanceSchema.index({ isVerified: 1, createdAt: -1, _id: -1 }); // paginated listing (cursor tie-breaker)

module.exports = mongoose.model("Ambulance", AmbulanceSchema);
