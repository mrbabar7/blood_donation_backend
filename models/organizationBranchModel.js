const mongoose = require("mongoose");

// One location of an organization, with its own licence. The first branch comes from
// the application; more branches are added in a later feature (F5).
// The licence key (normalized licence number) is unique among branches that count
// for duplicate checks, so the same licence can't be registered twice.
// closed: the organization stopped operating this branch (F5); its listing is hidden.
const BRANCH_STATUSES = ["under_review", "active", "rejected", "withdrawn", "closed"];

const branchSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    status: { type: String, enum: BRANCH_STATUSES, default: "under_review" },
    isMain: { type: Boolean, default: false },
    // The licence expiry date the owner was last warned about (F2 daily job), so each expiry warns once.
    expiryWarnedFor: { type: String, default: "" },
    expiredToldFor: { type: String, default: "" }, // the same, for the day it expired (blood banks)
    name: { type: String, required: true, trim: true, maxlength: 120 },
    phone: { type: String, required: true, trim: true },
    address: {
      province: { type: String, required: true },
      city: { type: String, required: true, trim: true },
      fullAddress: { type: String, required: true, trim: true },
      // Lowercased, punctuation-free address + city, for the duplicate-address flag.
      key: { type: String, default: "" },
    },
    location: {
      latitude: { type: Number, required: true },
      longitude: { type: Number, required: true },
    },
    open24h: { type: Boolean, default: false },
    openMinutes: { type: Number, default: null, min: 0, max: 1439 },
    closeMinutes: { type: Number, default: null, min: 0, max: 1439 },
    operatingDays: { type: [String], default: [] },
    licence: {
      number: { type: String, required: true, trim: true },
      key: { type: String, required: true },
      authorityCode: { type: String, required: true },
      authorityName: { type: String, required: true },
      issueDate: { type: String, required: true }, // YYYY-MM-DD
      expiryDate: { type: String, required: true }, // YYYY-MM-DD
    },
    dedupeActive: { type: Boolean, default: true },
    // Branches added after verification come from a reviewed new-branch request (F5).
    requestId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationRequest", default: null },
    // Paused for now (services/organizations/branchPause.js): no new requests. The owner's pause
    // and the platform's are separate, so lifting one never lifts the other.
    pauses: {
      owner: { at: { type: Date, default: null }, by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null }, reason: { type: String, default: "", maxlength: 500 } },
      platform: {
        at: { type: Date, default: null },
        by: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
        reason: { type: String, default: "", maxlength: 500 },
        // Blood already held may not be handed over either.
        stopCollections: { type: Boolean, default: false },
      },
    },
    closedAt: { type: Date, default: null },
    closedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    closedReason: { type: String, default: "", maxlength: 500 },
  },
  { timestamps: true },
);

branchSchema.index({ "licence.key": 1 }, { unique: true, partialFilterExpression: { dedupeActive: true } });
branchSchema.index({ organizationId: 1 });
branchSchema.index({ "address.key": 1 }, { partialFilterExpression: { dedupeActive: true } });

module.exports = mongoose.model("OrganizationBranch", branchSchema);
module.exports.BRANCH_STATUSES = BRANCH_STATUSES;
