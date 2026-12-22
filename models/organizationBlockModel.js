const mongoose = require("mongoose");

// A person blocked an organization's messages. While it exists neither side can send
// in their conversations, and staff can't start new ones. The person can undo it.
const schema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
  },
  { timestamps: true },
);
schema.index({ userId: 1, organizationId: 1 }, { unique: true });
schema.index({ organizationId: 1 });

module.exports = mongoose.model("OrganizationBlock", schema);
