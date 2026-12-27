const mongoose = require("mongoose");

// Changes to a verified organization that need the platform team's review (F2):
//   licence_renewal     the owner or a manager sends a renewed licence for a branch
//   ownership_transfer  the owner (or an admin, when the owner is gone) hands the
//                       organization to another person, who must accept and prove identity
//   new_branch          the owner or a manager adds a branch; it goes live once reviewed (F5)
// Documents live inside the request.
const REQUEST_TYPES = ["licence_renewal", "ownership_transfer", "new_branch"];
const REQUEST_STATUSES = [
  "draft", // being prepared by the requester
  "awaiting_acceptance", // ownership transfer: waiting for the new owner
  "submitted", // waiting for the platform team
  "approved",
  "rejected",
  "cancelled",
  "declined", // the proposed new owner said no
];

const fileSchema = new mongoose.Schema(
  {
    kind: { type: String, required: true },
    status: { type: String, enum: ["current", "replaced", "erased"], default: "current" },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    mimeType: { type: String, required: true },
    bytes: { type: Number, required: true },
    sha256: { type: String, required: true },
    originalName: { type: String, default: "" },
    storage: {
      provider: { type: String, required: true },
      publicId: { type: String, required: true },
      format: { type: String, required: true },
    },
  },
  { timestamps: true },
);

const eventSchema = new mongoose.Schema(
  {
    type: { type: String, required: true },
    actorType: { type: String, enum: ["user", "admin", "system"], required: true },
    actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
    actorName: { type: String, default: "" },
    at: { type: Date, default: Date.now },
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { _id: false },
);

const requestSchema = new mongoose.Schema(
  {
    type: { type: String, enum: REQUEST_TYPES, required: true },
    status: { type: String, enum: REQUEST_STATUSES, default: "draft" },
    revision: { type: Number, default: 0 },
    form: { type: Number, default: 1 }, // as in organizationApplicationModel.js
    identityErasedAt: { type: Date, default: null },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationBranch", default: null },
    // Who started it: a member (requestedBy) or a platform admin (requestedByAdmin).
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    requestedByAdmin: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
    requestedByName: { type: String, default: "" },
    // licence_renewal: { number, issueDate, expiryDate }
    // ownership_transfer: { note, formerOwnerStays, newOwner: { fullName, designation, cnic } }
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
    // ownership_transfer: the person who becomes the owner.
    targetUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    targetName: { type: String, default: "" },
    files: { type: [fileSchema], default: [] },
    submittedAt: { type: Date, default: null },
    review: {
      checks: { type: mongoose.Schema.Types.Mixed, default: {} },
      approval: {
        requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
        requestedByName: { type: String, default: "" },
        requestedAt: { type: Date, default: null },
      },
      sentBack: { by: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null }, byName: { type: String, default: "" }, at: { type: Date, default: null }, reason: { type: String, default: "" } },
      decidedAt: { type: Date, default: null },
      decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
      decidedByName: { type: String, default: "" },
      note: { type: String, default: "" },
    },
    // At most one open request of each type per organization, and one licence renewal per
    // branch: only renewals have a branch while they are open (see the index below).
    open: { type: Boolean, default: true },
    history: { type: [eventSchema], default: [] },
  },
  { timestamps: true },
);

requestSchema.index({ organizationId: 1, type: 1, branchId: 1 }, { unique: true, partialFilterExpression: { open: true } });
requestSchema.index({ status: 1, type: 1, submittedAt: 1 });
requestSchema.index({ targetUserId: 1, status: 1 });

const Request = mongoose.model("OrganizationRequest", requestSchema);

// Databases made earlier still have an index that allows one renewal per organization. It is
// removed once the index above exists, before the first renewal starts.
let replaced = null;
Request.allowRenewalPerBranch = () => {
  replaced ??= (async () => {
    await Request.createIndexes();
    if (await Request.collection.indexExists("organizationId_1_type_1")) await Request.collection.dropIndex("organizationId_1_type_1");
  })().catch((err) => {
    if (err && err.codeName === "IndexNotFound") return; // another server was first
    replaced = null; // tried again next time
    throw err;
  });
  return replaced;
};

module.exports = Request;
module.exports.REQUEST_TYPES = REQUEST_TYPES;
module.exports.REQUEST_STATUSES = REQUEST_STATUSES;
