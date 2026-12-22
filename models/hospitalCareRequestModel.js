const mongoose = require("mongoose");
const cat = require("../services/organizations/hospitalCatalogue");

// A patient request from a donor or seeker to one branch of a verified hospital, for one
// service of one department:
//   pending -> accepted (a time for an appointment, a bed held for some hours, or an
//              answer to an enquiry) -> completed | no_show
//   pending -> declined (with a reason) | expired (nobody answered in time)
//   pending or accepted -> cancelled (patient, staff with a note, or the system)
// Enquiries end when answered (status "answered").
const STATUSES = ["pending", "accepted", "answered", "completed", "no_show", "declined", "cancelled", "expired"];
const OPEN_STATUSES = ["pending", "accepted"];
const DECLINE_REASONS = ["fully_booked", "not_available", "needs_referral", "outside_scope", "not_reachable", "duplicate", "other"];
const CANCEL_REASONS = ["not_needed", "went_elsewhere", "took_too_long", "other"];
const SEXES = ["female", "male", "other", ""];
const RELATIONS = ["self", "family", "other"];

const requestSchema = new mongoose.Schema(
  {
    requesterId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    requesterName: { type: String, default: "" },
    contactPhone: { type: String, required: true, maxlength: 20 },
    patient: {
      name: { type: String, required: true, maxlength: 60 },
      age: { type: Number, min: 0, max: 120, default: null },
      sex: { type: String, enum: SEXES, default: "" },
      relation: { type: String, enum: RELATIONS, default: "self" },
    },
    note: { type: String, default: "", maxlength: 500 },

    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationBranch", required: true },
    listingId: { type: mongoose.Schema.Types.ObjectId, ref: "Hospital", required: true },
    hospitalName: { type: String, required: true },
    departmentId: { type: mongoose.Schema.Types.ObjectId, required: true },
    departmentName: { type: String, required: true },
    serviceId: { type: mongoose.Schema.Types.ObjectId, required: true },
    serviceKey: { type: String, required: true },
    serviceName: { type: String, required: true },
    mode: { type: String, enum: ["appointment", "bed", "enquiry"], required: true },
    bedKind: { type: String, enum: [...Object.keys(cat.BEDS), ""], default: "" },
    preferredDate: { type: String, default: "" },
    preferredWindow: { type: String, enum: [...cat.WINDOWS, ""], default: "" },
    hasReferral: { type: Boolean, default: false },

    status: { type: String, enum: STATUSES, default: "pending" },
    open: { type: Boolean, default: true },
    // Accepted appointment: when to come. Accepted bed: held until. Enquiry: the answer.
    scheduledAt: { type: Date, default: null },
    holdUntil: { type: Date, default: null },
    instructions: { type: String, default: "", maxlength: 500 },
    answer: { type: String, default: "", maxlength: 1000 },
    declineReason: { type: String, enum: [...DECLINE_REASONS, ""], default: "" },
    cancelReason: { type: String, default: "" },
    cancelledBy: { type: String, enum: ["", "requester", "staff", "system"], default: "" },
    staffNote: { type: String, default: "", maxlength: 300 },
    respondedAt: { type: Date, default: null },
    respondedByName: { type: String, default: "" },
    endedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },

    history: {
      type: [
        {
          status: String,
          at: Date,
          by: { type: String, enum: ["requester", "staff", "system"] },
          byName: { type: String, default: "" },
          note: { type: String, default: "" },
          _id: false,
        },
      ],
      default: [],
    },
    revision: { type: Number, default: 0 },
  },
  { timestamps: true },
);

requestSchema.index({ requesterId: 1, createdAt: -1 });
requestSchema.index({ organizationId: 1, branchId: 1, status: 1, createdAt: 1 });
requestSchema.index({ open: 1, expiresAt: 1 });
// One open request per person for the same service at the same branch.
requestSchema.index({ requesterId: 1, branchId: 1, serviceId: 1 }, { unique: true, partialFilterExpression: { open: true } });

module.exports = mongoose.model("HospitalCareRequest", requestSchema);
module.exports.STATUSES = STATUSES;
module.exports.OPEN_STATUSES = OPEN_STATUSES;
module.exports.DECLINE_REASONS = DECLINE_REASONS;
module.exports.CANCEL_REASONS = CANCEL_REASONS;
module.exports.SEXES = SEXES;
module.exports.RELATIONS = RELATIONS;
