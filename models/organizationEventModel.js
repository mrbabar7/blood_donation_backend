const mongoose = require("mongoose");

// Append-only history of everything that happens to an application or organization:
// created, saved, document uploaded or viewed, submitted, withdrawn (and, from F2, every
// Admin decision). It is the verification history; rows are never edited or deleted.
const eventSchema = new mongoose.Schema(
  {
    applicationId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationApplication", default: null },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", default: null },
    actorType: { type: String, enum: ["user", "admin", "system"], required: true },
    actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
    type: { type: String, required: true },
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
    at: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

eventSchema.index({ applicationId: 1, at: 1 });
eventSchema.index({ organizationId: 1, at: 1 });

module.exports = mongoose.model("OrganizationEvent", eventSchema);
