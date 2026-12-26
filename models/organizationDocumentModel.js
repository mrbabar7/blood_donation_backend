const mongoose = require("mongoose");

// A document uploaded with an organization application. The file itself is stored
// privately (services/organizations/documentStorage.js): it has no public URL and
// opens only through a short-lived signed link issued to an allowed person.
// Replacing a document keeps the old row as "replaced" for the verification history
// and deletes the old file.
const documentSchema = new mongoose.Schema(
  {
    applicationId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationApplication", required: true },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    kind: { type: String, required: true },
    status: { type: String, enum: ["current", "replaced", "removed", "erased"], default: "current" },
    mimeType: { type: String, required: true },
    bytes: { type: Number, required: true },
    sha256: { type: String, required: true },
    originalName: { type: String, default: "", maxlength: 200 },
    storage: {
      provider: { type: String, required: true },
      publicId: { type: String, required: true },
      format: { type: String, required: true },
    },
    endedAt: { type: Date, default: null },
    erasedAt: { type: Date, default: null }, // the file is gone, this line stays
  },
  { timestamps: true },
);

// At most one current document of each kind per application.
documentSchema.index(
  { applicationId: 1, kind: 1 },
  { unique: true, partialFilterExpression: { status: "current" } },
);

module.exports = mongoose.model("OrganizationDocument", documentSchema);
