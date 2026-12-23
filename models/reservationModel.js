const mongoose = require("mongoose");

// Blood-bank reservation: a seeker asks a listed blood bank to hold units of a blood
// group. Staff of the verified organization answer it (F8):
//   pending -> confirmed (held until holdUntil) -> fulfilled | no_show | expired
//   pending -> declined | expired (no answer in time)
//   pending | confirmed -> cancelled (by the seeker, or the platform with closedReason)
// Shown in the seeker's Requests tab as "<Bank> · B+ reservation · Pending".
const STATUSES = ["pending", "confirmed", "declined", "cancelled", "fulfilled", "no_show", "expired"];
const OPEN_STATUSES = ["pending", "confirmed"];

const reservationSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    bankId: { type: mongoose.Schema.Types.ObjectId, ref: "BloodBank", required: true },
    // The verified organization and branch behind the listing, when there is one.
    organizationId: { type: mongoose.Schema.Types.ObjectId, default: null },
    branchId: { type: mongoose.Schema.Types.ObjectId, default: null },
    bankName: { type: String, required: true },
    bloodGroup: { type: String, required: true },
    units: { type: Number, default: 1, min: 1, max: 20 },
    requesterName: { type: String, default: "" },
    requesterPhone: { type: String, default: "" },
    // Optional details from the seeker.
    neededBy: { type: String, default: "" }, // YYYY-MM-DD
    note: { type: String, default: "", maxlength: 300 },
    status: { type: String, enum: STATUSES, default: "pending" },
    respondedAt: { type: Date, default: null },
    holdUntil: { type: Date, default: null },
    declineReason: { type: String, default: "" },
    staffNote: { type: String, default: "", maxlength: 300 },
    // Units taken from the branch inventory when it was collected.
    issued: { type: [{ lotId: mongoose.Schema.Types.ObjectId, units: Number, _id: false }], default: [] },
    // Why the platform closed it, e.g. "bank_reverification" for legacy listings (F2).
    closedReason: { type: String, default: "" },
    history: {
      type: [
        {
          status: String,
          at: Date,
          by: { type: String, enum: ["seeker", "staff", "system"] },
          byName: { type: String, default: "" },
          note: { type: String, default: "" },
          _id: false,
        },
      ],
      default: [],
    },
    revision: { type: Number, default: 0 },
  },
  { timestamps: true }
);

reservationSchema.index({ userId: 1, createdAt: -1 });
reservationSchema.index({ bankId: 1, status: 1 });
reservationSchema.index({ organizationId: 1, branchId: 1, status: 1, createdAt: -1 });
reservationSchema.index({ status: 1, holdUntil: 1 });
reservationSchema.index({ status: 1, createdAt: 1 });

module.exports = mongoose.model("BankReservation", reservationSchema);
module.exports.STATUSES = STATUSES;
module.exports.OPEN_STATUSES = OPEN_STATUSES;
