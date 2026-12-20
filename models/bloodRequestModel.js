// Parent of the new Request Lifecycle (engine "v2", Phase 1). One per seeker
// request; its Units and their cards (DonationRequest with engine "v2") hang off it.
// Phase 1 creates method "simple" only; the appointment / streak fields are the
// shared foundation and stay unused until their phases.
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
    version: { type: Number, default: 0 },
  },
  { timestamps: true },
);

bloodRequestSchema.index({ seekerId: 1, createdAt: -1 });
bloodRequestSchema.index(
  { "checkIn.nextAt": 1 },
  { partialFilterExpression: { "checkIn.nextAt": { $type: "date" } } },
);

module.exports = mongoose.model("BloodRequest", bloodRequestSchema);
