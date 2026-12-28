// Parent of the new Request Lifecycle (engine "v2", Phase 1). One per seeker
// request; its Units and their cards (DonationRequest with engine "v2") hang off it.
// Simple (one Unit), Streak (2 to 20 Units under one Parent Campaign, FD 11) and
// Appointment (one or more Units on a set date, FD 10).
const mongoose = require("mongoose");

const bloodRequestSchema = new mongoose.Schema(
  {
    seekerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    method: { type: String, enum: ["simple", "appointment", "streak"], required: true },
    bloodGroup: { type: String, required: true, trim: true },
    // Each request has its own location; defaults to the primary address (Q-DISC-3).
    location: {
      addressId: { type: mongoose.Schema.Types.ObjectId, ref: "Address", default: null },
      province: { type: String, default: "", trim: true },
      city: { type: String, default: "", trim: true },
      addressLine: { type: String, default: "", trim: true },
      coords: { latitude: { type: Number, default: null, min: -90, max: 90 }, longitude: { type: Number, default: null, min: -180, max: 180 } },
    },
    seekerName: { type: String, default: "", trim: true },
    seekerPhone: { type: String, default: "", trim: true },
    notes: { type: String, default: "", trim: true, maxlength: 1000 },
    // Simple validity T1: 24h default, 2 to 7 days, or Unlimited (Q-SIM-1).
    validity: {
      hours: { type: Number, default: 24, min: 24, max: 168 },
      unlimited: { type: Boolean, default: false },
    },
    // Unlimited check-ins (Simple, every 72h).
    checkIn: {
      nextAt: { type: Date, default: null },
      missed: { type: Number, default: 0 },
    },
    unitsTotal: { type: Number, default: 1, min: 1 },
    // Streak Parent Campaign (FD 11.2, 11.5; Q-STK-11). Null for Simple.
    campaign: {
      type: new mongoose.Schema(
        {
          // active | awaiting_decision | closing | fulfilled | partially_fulfilled | not_fulfilled
          status: { type: String, default: "active" },
          cd: { type: Date, default: null }, // shared Campaign Deadline; null = Unlimited
          unlimited: { type: Boolean, default: false },
          decisionDueAt: { type: Date, default: null },
          checkIn: {
            nextAt: { type: Date, default: null },
            promptedAt: { type: Date, default: null },
            prompts: { type: Number, default: 0 },
          },
          // When the worker must look at the campaign next (CD, decision, check-in)
          nextAt: { type: Date, default: null },
          endedAt: { type: Date, default: null },
          endedBy: { type: String, default: null }, // seeker | no_answer | checkin | account_closed
          finalAt: { type: Date, default: null },
          completedUnits: { type: Number, default: 0 },
        },
        { _id: false },
      ),
      default: null,
    },
    // Appointment (FD 10): the date (PKT) and its fixed times. Null for other methods.
    appointment: {
      type: new mongoose.Schema(
        {
          date: { type: String, default: null }, // YYYY-MM-DD
          cutoff: { type: Date, default: null }, // 00:00 PKT at the start of the date
          chooseOpensAt: { type: Date, default: null }, // 48h before the cutoff
          dateEnd: { type: Date, default: null }, // 24:00 PKT on the date
        },
        { _id: false },
      ),
      default: null,
    },
    // "Hide from My List" for a finished campaign (D-3): the seeker's own list only.
    seekerHiddenAt: { type: Date, default: null },
    version: { type: Number, default: 0 },
  },
  { timestamps: true },
);

bloodRequestSchema.index({ seekerId: 1, createdAt: -1 });
bloodRequestSchema.index({ "campaign.nextAt": 1 }, { partialFilterExpression: { "campaign.nextAt": { $type: "date" } } });
bloodRequestSchema.index(
  { "checkIn.nextAt": 1 },
  { partialFilterExpression: { "checkIn.nextAt": { $type: "date" } } },
);

module.exports = mongoose.model("BloodRequest", bloodRequestSchema);
