// An Admin case for a new-engine card in Needs Attention (FD 13; Implementation
// Readiness Phase 3). One case per card. The card keeps the parties' statements;
// the case keeps the Admin's work: assignment, contact attempts, the outcome with
// its basis, appeals, and the evidence retention clock.
const mongoose = require("mongoose");

const { ObjectId } = mongoose.Schema.Types;

const contactSchema = new mongoose.Schema(
  {
    adminId: { type: ObjectId, ref: "Admin", required: true },
    at: { type: Date, required: true },
    party: { type: String, enum: ["seeker", "donor"], required: true },
    method: { type: String, enum: ["call", "chat", "sms", "email", "other"], required: true },
    // "no_response" attempts are what can make a party "silent" (Q-ADM-4).
    result: { type: String, enum: ["reached", "no_response"], required: true },
    note: { type: String, default: "" },
  },
  { _id: true },
);

const appealSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ["seeker", "donor"], required: true },
    userId: { type: ObjectId, ref: "User", required: true },
    at: { type: Date, required: true },
    reason: { type: String, default: "" },
    status: { type: String, enum: ["pending", "upheld", "changed"], default: "pending" },
    decidedBy: { type: ObjectId, ref: "Admin", default: null },
    decidedAt: { type: Date, default: null },
    newOutcome: { type: String, default: null },
    note: { type: String, default: "" },
  },
  { _id: true },
);

const adminCaseSchema = new mongoose.Schema(
  {
    cardId: { type: ObjectId, ref: "DonationRequest", required: true, unique: true },
    requestId: { type: ObjectId, ref: "BloodRequest", default: null },
    seekerUserId: { type: ObjectId, ref: "User", required: true },
    donorId: { type: ObjectId, ref: "Donor", required: true },
    donorUserId: { type: ObjectId, ref: "User", default: null },
    reason: { type: String, enum: ["failure_disputed", "failure_unanswered", "no_outcome_72h"], required: true },
    status: { type: String, enum: ["open", "closed"], default: "open" },
    openedAt: { type: Date, required: true },
    assignedAdminId: { type: ObjectId, ref: "Admin", default: null },
    assignedAt: { type: Date, default: null },
    contacts: { type: [contactSchema], default: [] },
    outcome: {
      status: { type: String, default: null },
      // both_confirmed | strong_evidence | reliable_evidence | unverified
      basis: { type: String, default: null },
      verifiedDonationDate: { type: Date, default: null },
      note: { type: String, default: "" },
      decidedBy: { type: ObjectId, ref: "Admin", default: null },
      decidedAt: { type: Date, default: null },
    },
    // Parties restricted for non-cooperation when the case closed (never automatic).
    restrictedRoles: { type: [String], default: [] },
    appeals: { type: [appealSchema], default: [] },
    // Evidence retention: 12 months from final closure, paused while a case or an
    // appeal is open or a legal hold is set.
    legalHold: { type: Boolean, default: false },
    closedAt: { type: Date, default: null },
    retainUntil: { type: Date, default: null },
    lastActivityAt: { type: Date, default: null },
    version: { type: Number, default: 0 },
  },
  { timestamps: true },
);

adminCaseSchema.index({ status: 1, openedAt: 1 });
adminCaseSchema.index({ assignedAdminId: 1, status: 1 });
adminCaseSchema.index({ "appeals.status": 1 });
adminCaseSchema.index({ retainUntil: 1 }, { partialFilterExpression: { retainUntil: { $type: "date" } } });

module.exports = mongoose.model("AdminCase", adminCaseSchema);
