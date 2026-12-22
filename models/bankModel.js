const mongoose = require("mongoose");

const BloodBankSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    formType: { type: String, default: "bloodbank" },
    name: { type: String, required: true },
    orgType: { type: String, required: true },
    timing: { type: String, required: true },
    phone: { type: String, default: "" },
    category: { type: [String], required: true },
    operatingDays: { type: [String] },
    website: { type: String, default: "" },
    address: { type: String, required: true },
    // Normalized address (Province + City + Full Address). `address` stays as the
    // composed display string ("Street, City, Province") so older clients and
    // search keep working. Coordinates live in `location` below, not here.
    // Legacy records only have `address`; migrate with scripts/migrateDirectoryRefactor.js.
    addressDetails: {
      province: { type: String, trim: true, default: "" },
      city: { type: String, trim: true, default: "" },
      fullAddress: { type: String, trim: true, default: "" },
      source: { type: String, enum: ["manual", "gps", "legacy"], default: "manual" },
    },
    // Admin-controlled trust badge (PDF's "Verified" pill). Defaults false — there's
    // no admin panel in this build, so flipping this to true currently means a direct
    // DB update (e.g. via MongoDB Compass/Atlas) until a real admin screen exists.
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
    // Live per-blood-group stock (PDF screen 29), owner-editable via the app.
    stock: {
      type: [{ bloodGroup: String, level: { type: String, enum: ["high", "medium", "low", "none"], default: "none" } }],
      default: [],
    },
    // When the stock levels last changed (F3 dashboard shows stale stock).
    stockUpdatedAt: { type: Date, default: null },

    // Set only on listings published by the blood bank review (F2): the verified
    // organization and branch this listing shows. Listings without it are legacy
    // listings from the old form; they are never public and must re-register
    // (services/organizations/listing.js). Existing records are not changed.
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", default: null },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationBranch", default: null },
  },
  { timestamps: true },
);

// Matches BloodBankDiscovery.js's find({ isVerified: true }).sort({ createdAt: -1 }).
BloodBankSchema.index({ isVerified: 1, createdAt: -1 });
BloodBankSchema.index({ isVerified: 1, createdAt: -1, _id: -1 }); // paginated listing (cursor tie-breaker)
// One public listing per verified branch.
BloodBankSchema.index({ branchId: 1 }, { unique: true, partialFilterExpression: { branchId: { $type: "objectId" } } });

module.exports = mongoose.model("BloodBank", BloodBankSchema);
