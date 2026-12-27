const mongoose = require("mongoose");

// A person's application to register an organization (feature F1).
// Draft: saved section by section and resumable; never visible to Admin.
// Submitted: complete and validated; the Organization, its main Branch and a pending
// Owner membership exist, and the application waits for Admin review (F2 adds the
// review statuses). Withdrawn: ended by the applicant; kept for history.
// draft -> submitted -> in_review -> changes_requested -> submitted ... -> approved | rejected.
// withdrawn is the applicant stopping it. See services/organizations/review.js (F2).
const APPLICATION_STATUSES = ["draft", "submitted", "in_review", "changes_requested", "approved", "rejected", "withdrawn"];

const checkSchema = new mongoose.Schema(
  {
    result: { type: String, enum: ["passed", "failed", null], default: null },
    note: { type: String, default: "" },
    method: { type: String, default: "" }, // licence_pbta only: how PBTA records were checked
    reference: { type: String, default: "" },
    by: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
    byName: { type: String, default: "" },
    at: { type: Date, default: null },
  },
  { _id: false },
);

const applicationSchema = new mongoose.Schema(
  {
    applicantId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    type: { type: String, enum: ["bloodbank", "ambulance", "hospital"], required: true },
    status: { type: String, enum: APPLICATION_STATUSES, default: "draft" },
    // 2: the blood bank registration form with `services` and `doctor`. 1: the shared form.
    form: { type: Number, default: 1 },
    // Increases on every change, so the app can refuse to overwrite a newer save.
    revision: { type: Number, default: 0 },
    organization: {
      legalName: { type: String, default: "" },
      tradingName: { type: String, default: "" },
      legalForm: { type: String, default: "" },
      registrationNumber: { type: String, default: "" },
      registrationAuthority: { type: String, default: "" },
    },
    branch: {
      name: { type: String, default: "" },
      phone: { type: String, default: "" },
      province: { type: String, default: "" },
      city: { type: String, default: "" },
      fullAddress: { type: String, default: "" },
      location: { type: new mongoose.Schema({ latitude: Number, longitude: Number }, { _id: false }), default: null },
      open24h: { type: Boolean, default: false },
      openMinutes: { type: Number, default: null },
      closeMinutes: { type: Number, default: null },
      operatingDays: { type: [String], default: [] },
    },
    representative: {
      fullName: { type: String, default: "" },
      designation: { type: String, default: "" },
      cnic: { type: String, default: "" }, // 13 digits
      isOwner: { type: Boolean, default: null },
    },
    licence: {
      number: { type: String, default: "" },
      issueDate: { type: String, default: "" },
      expiryDate: { type: String, default: "" },
      kind: { type: String, default: "" },
    },
    // Blood banks only (services/bloodBank/registration.js).
    services: {
      components: { type: [String], default: [] },
      facilities: { type: [String], default: [] },
      hospitalBased: { type: Boolean, default: null },
      parentHospital: { type: String, default: "" },
      email: { type: String, default: "" },
      website: { type: String, default: "" },
      secondPhone: { type: String, default: "" },
    },
    doctor: { fullName: { type: String, default: "" }, pmdcNumber: { type: String, default: "" } },
    // When the identity card pictures were deleted (services/organizations/identityFiles.js).
    identityErasedAt: { type: Date, default: null },
    declarationAccepted: { type: Boolean, default: false },
    submittedAt: { type: Date, default: null },
    withdrawnAt: { type: Date, default: null },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", default: null },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationBranch", default: null },
    // Facts for the Admin reviewer (F2), never shown to the applicant, for example
    // "another organization is already registered at this address".
    resubmittedAt: { type: Date, default: null },
    review: {
      assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
      assignedName: { type: String, default: "" },
      assignedAt: { type: Date, default: null },
      checks: {
        licence_details: { type: checkSchema, default: () => ({}) },
        licence_document: { type: checkSchema, default: () => ({}) },
        licence_pbta: { type: checkSchema, default: () => ({}) },
        legal_registration: { type: checkSchema, default: () => ({}) },
        representative_identity: { type: checkSchema, default: () => ({}) },
        authorization: { type: checkSchema, default: () => ({}) },
        responsible_doctor: { type: checkSchema, default: () => ({}) },
        location: { type: checkSchema, default: () => ({}) },
      },
      video: {
        status: { type: String, enum: ["not_scheduled", "scheduled", "passed", "failed", "no_show"], default: "not_scheduled" },
        scheduledAt: { type: Date, default: null },
        method: { type: String, default: "" },
        link: { type: String, default: "" },
        instructions: { type: String, default: "" },
        notes: { type: String, default: "" },
        confirmations: {
          originalCnic: { type: Boolean, default: false },
          originalLicence: { type: Boolean, default: false },
          identityMatched: { type: Boolean, default: false },
          atBranch: { type: Boolean, default: false },
        },
        outcomeAt: { type: Date, default: null },
        by: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
        byName: { type: String, default: "" },
      },
      corrections: {
        type: [{ section: String, field: String, reason: String, _id: false }],
        default: [],
      },
      correctionMessage: { type: String, default: "" },
      correctionsRequestedAt: { type: Date, default: null },
      rejection: {
        reasons: { type: [String], default: [] },
        note: { type: String, default: "" },
      },
      // Two-person approval: the reviewer proposes, a different admin confirms.
      approval: {
        requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
        requestedByName: { type: String, default: "" },
        requestedAt: { type: Date, default: null },
      },
      // The second admin didn't agree. Kept when approval is proposed again.
      sentBack: {
        by: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
        byName: { type: String, default: "" },
        at: { type: Date, default: null },
        reason: { type: String, default: "" },
      },
      decidedAt: { type: Date, default: null },
      decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
      decidedByName: { type: String, default: "" },
    },
    reviewFlags: {
      type: [
        { code: String, detail: String, relatedBranchId: mongoose.Schema.Types.ObjectId, _id: false },
      ],
      default: [],
    },
  },
  { timestamps: true },
);

applicationSchema.index({ applicantId: 1, status: 1, updatedAt: -1 });
applicationSchema.index({ status: 1, submittedAt: 1 });
applicationSchema.index({ "review.video.status": 1, "review.video.scheduledAt": 1 });

module.exports = mongoose.model("OrganizationApplication", applicationSchema);
module.exports.APPLICATION_STATUSES = APPLICATION_STATUSES;
