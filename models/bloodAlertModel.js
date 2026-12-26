const mongoose = require("mongoose");

// Alerts about blood bank requests that still have to go out. An alert is saved in the same
// transaction as the step it is about, so a step is never saved without its alert, and is
// sent right after. If the server stops in between, the job sends it (services/bloodBank/alerts.js).
const alertSchema = new mongoose.Schema(
  {
    requestId: { type: mongoose.Schema.Types.ObjectId, required: true },
    event: { type: String, required: true },
    side: { type: String, enum: ["staff", "requester"], required: true },
    // sent, or skipped when it no longer made sense, or failed after several tries
    state: { type: String, enum: ["pending", "sent", "skipped", "failed"], default: "pending" },
    // People who already got it: a second try doesn't alert them again.
    sentTo: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    attempts: { type: Number, default: 0 },
    // Not before this time: another server may be sending it.
    notBefore: { type: Date, required: true },
    createdAt: { type: Date, required: true },
  },
  { timestamps: false, autoIndex: false, autoCreate: false, collection: "blood_alerts" },
);

alertSchema.index({ state: 1, notBefore: 1 });
alertSchema.index({ requestId: 1, state: 1 });
alertSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

module.exports = mongoose.model("BloodAlert", alertSchema);
