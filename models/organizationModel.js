const mongoose = require("mongoose");

// A healthcare service organization (Blood Bank first; Ambulance and Hospital later).
// Created when an application is submitted, never public until Admin verifies it
// (feature F2). An organization has no login of its own: people act for it through
// memberships (organizationMembershipModel.js).
//
// `dedupeActive` is true while the organization counts for duplicate checks (under
// review now; verified, suspended or expired later). A partial unique index on the
// normalized registration key makes the "one organization per registration" rule
// hold even when two applications are submitted at the same moment.
// under_review -> verified (approved) | rejected | withdrawn; verified <-> suspended (F2).
// Only "verified" counts as active anywhere (services/organizations/access.js).
const ORGANIZATION_STATUSES = ["under_review", "verified", "rejected", "suspended", "withdrawn"];

const organizationSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ["bloodbank", "ambulance", "hospital"], required: true },
    status: { type: String, enum: ORGANIZATION_STATUSES, default: "under_review" },
    legalName: { type: String, required: true, trim: true, maxlength: 150 },
    tradingName: { type: String, trim: true, maxlength: 150, default: "" },
    legalForm: { type: String, required: true },
    registrationNumber: { type: String, trim: true, maxlength: 60, default: "" },
    registrationAuthority: { type: String, trim: true, maxlength: 120, default: "" },
    // Normalized legal form + registration number; empty for bodies with no registration.
    registrationKey: { type: String, default: "" },
    province: { type: String, required: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    applicationId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationApplication", required: true },
    dedupeActive: { type: Boolean, default: true },
    verifiedAt: { type: Date, default: null },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
    suspension: {
      reason: { type: String, default: "" },
      code: { type: String, default: "" }, // "admin" | "licence_expired" | "owner_left"
      at: { type: Date, default: null },
      // The admin who suspended it; a different admin reinstates (separation of duties).
      by: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
      // Blood banks: blood already held may not be handed over either (a safety problem).
      stopCollections: { type: Boolean, default: false },
    },
  },
  { timestamps: true },
);

organizationSchema.index(
  { registrationKey: 1 },
  { unique: true, partialFilterExpression: { dedupeActive: true, registrationKey: { $type: "string", $gt: "" } } },
);
organizationSchema.index({ createdBy: 1, createdAt: -1 });

module.exports = mongoose.model("Organization", organizationSchema);
module.exports.ORGANIZATION_STATUSES = ORGANIZATION_STATUSES;
