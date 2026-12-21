// Non-cooperation restriction (FD 13, Q-ADM-4): 7 days from case closure, only for a
// party an Admin recorded as silent in a case that ended Closed - Unverified. Never
// automatic. A restricted donor gets no new requests and is hidden from discovery
// (mirrored on Donor.requestRestrictedUntil); a restricted seeker may hold at most
// one active Simple request. An Admin can lift it; the party can appeal it once.
const mongoose = require("mongoose");

const { ObjectId } = mongoose.Schema.Types;

const userRestrictionSchema = new mongoose.Schema(
  {
    userId: { type: ObjectId, ref: "User", required: true },
    role: { type: String, enum: ["seeker", "donor"], required: true },
    donorId: { type: ObjectId, ref: "Donor", default: null },
    kind: { type: String, enum: ["non_cooperation"], default: "non_cooperation" },
    caseId: { type: ObjectId, ref: "AdminCase", required: true },
    from: { type: Date, required: true },
    until: { type: Date, required: true },
    createdBy: { type: ObjectId, ref: "Admin", required: true },
    liftedAt: { type: Date, default: null },
    liftedBy: { type: ObjectId, ref: "Admin", default: null },
    liftReason: { type: String, default: "" },
    appeal: {
      at: { type: Date, default: null },
      reason: { type: String, default: "" },
      status: { type: String, enum: [null, "pending", "upheld", "lifted"], default: null },
      decidedBy: { type: ObjectId, ref: "Admin", default: null },
      decidedAt: { type: Date, default: null },
    },
  },
  { timestamps: true },
);

userRestrictionSchema.index({ userId: 1, until: -1 });
userRestrictionSchema.index({ caseId: 1, role: 1 }, { unique: true });

module.exports = mongoose.model("UserRestriction", userRestrictionSchema);
