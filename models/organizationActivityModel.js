const mongoose = require("mongoose");

// What happened inside an organization, for its dashboard and for platform oversight
// (F3, F9): reservations answered, stock changed, staff added, licence renewed, and so on.
// Entries are kept for about 13 months. `data` holds only what the feed shows: no
// documents, CNICs or phone numbers.
const ACTOR_TYPES = ["user", "admin", "system"];

const activitySchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationBranch", default: null },
    type: { type: String, required: true, maxlength: 60 },
    actorType: { type: String, enum: ACTOR_TYPES, default: "system" },
    actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
    actorName: { type: String, default: "", maxlength: 120 },
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

activitySchema.index({ organizationId: 1, createdAt: -1, _id: -1 });
activitySchema.index({ createdAt: 1 }, { expireAfterSeconds: 400 * 24 * 60 * 60 });

module.exports = mongoose.model("OrganizationActivity", activitySchema);
module.exports.ACTOR_TYPES = ACTOR_TYPES;
