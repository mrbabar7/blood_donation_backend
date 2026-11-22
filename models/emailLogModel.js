const mongoose = require("mongoose");

// Delivery log (no message bodies — only metadata). Auto-expires after 60 days.
const emailLogSchema = new mongoose.Schema(
  {
    to: { type: String, required: true, maxlength: 320 },
    subject: { type: String, default: "", maxlength: 300 },
    template: { type: String, default: "", maxlength: 60 },
    status: { type: String, enum: ["sent", "failed"], required: true, index: true },
    error: { type: String, default: "", maxlength: 500 },
    messageId: { type: String, default: "" },
    source: { type: String, enum: ["db", "env"], default: "env" },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
emailLogSchema.index({ createdAt: -1 });
emailLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 24 * 3600 });

module.exports = mongoose.model("EmailLog", emailLogSchema);
