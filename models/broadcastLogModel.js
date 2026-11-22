const mongoose = require("mongoose");

// History of admin-sent push/in-app broadcasts, so the dashboard can show what
// went out, to whom, and how many accounts it reached (a real count).
const broadcastLogSchema = new mongoose.Schema(
  {
    title: { type: String, required: true },
    message: { type: String, required: true },
    audience: { type: String, default: "donors" }, // all | donors | seekers
    bloodType: { type: String, default: "all" },
    city: { type: String, default: "all" },
    link: { type: String, default: "" },
    recipientCount: { type: Number, default: 0 },
    failedCount: { type: Number, default: 0 },
    status: { type: String, enum: ["sending", "sent"], default: "sent" },
    sentBy: { type: String, default: "" },
    sentById: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
  },
  { timestamps: true }
);
broadcastLogSchema.index({ createdAt: -1 });

module.exports = mongoose.model("BroadcastLog", broadcastLogSchema);
