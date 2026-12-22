const mongoose = require("mongoose");

// A short-lived, single-viewer link to one private organization document (F2).
// Only the SHA-256 of the token is stored. Mongo removes expired tokens on its own.
const tokenSchema = new mongoose.Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    storage: {
      provider: { type: String, required: true },
      publicId: { type: String, required: true },
      format: { type: String, required: true },
    },
    mimeType: { type: String, required: true },
    fileName: { type: String, default: "document" },
    // Who the link was issued to, for the access history.
    actorType: { type: String, enum: ["user", "admin"], required: true },
    actorId: { type: mongoose.Schema.Types.ObjectId, required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, default: null },
    applicationId: { type: mongoose.Schema.Types.ObjectId, default: null },
    documentId: { type: mongoose.Schema.Types.ObjectId, default: null },
    expiresAt: { type: Date, required: true },
    // The first opening binds the link to that device (IP + browser); others are refused.
    boundTo: { type: String, default: "" },
    opens: { type: Number, default: 0 },
  },
  { timestamps: true },
);

tokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("OrganizationDocumentToken", tokenSchema);
