// Evidence for an Admin case (FD 13). Files are kept in private (authenticated)
// storage and are reached only through a short-lived signed link issued to the
// assigned Admin, the appeal Admin or a supervisor; every access is logged in
// CaseEvidenceAccess. The parties never see each other's files.
const mongoose = require("mongoose");

const { ObjectId } = mongoose.Schema.Types;

const caseEvidenceSchema = new mongoose.Schema(
  {
    caseId: { type: ObjectId, ref: "AdminCase", required: true },
    cardId: { type: ObjectId, ref: "DonationRequest", required: true },
    // Who added it: a party (statement or appeal) or an Admin.
    byRole: { type: String, enum: ["seeker", "donor", "admin"], required: true },
    byUserId: { type: ObjectId, default: null },
    stage: { type: String, enum: ["statement", "appeal", "admin"], default: "statement" },
    // Strong: a facility record. Supporting: chat, photos, timeline (FD 13).
    // Set by the reviewing Admin; parties only upload.
    tier: { type: String, enum: [null, "strong", "supporting"], default: null },
    note: { type: String, default: "" },
    mimeType: { type: String, default: "" },
    bytes: { type: Number, default: 0 },
    storage: {
      provider: { type: String, default: "cloudinary" },
      publicId: { type: String, default: null },
      format: { type: String, default: null },
    },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

caseEvidenceSchema.index({ caseId: 1, createdAt: 1 });

const accessSchema = new mongoose.Schema(
  {
    evidenceId: { type: ObjectId, ref: "CaseEvidence", required: true },
    caseId: { type: ObjectId, ref: "AdminCase", required: true },
    adminId: { type: ObjectId, ref: "Admin", required: true },
    // assigned | appeal | supervisor
    capacity: { type: String, required: true },
    action: { type: String, enum: ["view", "tier", "delete"], default: "view" },
    at: { type: Date, required: true },
    ip: { type: String, default: "" },
  },
  { timestamps: false },
);
accessSchema.index({ caseId: 1, at: -1 });

module.exports = {
  CaseEvidence: mongoose.model("CaseEvidence", caseEvidenceSchema),
  CaseEvidenceAccess: mongoose.model("CaseEvidenceAccess", accessSchema),
};
