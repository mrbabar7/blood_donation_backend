const mongoose = require("mongoose");

// One small record per person who asks a blood bank for blood. Every new request changes it
// first, so two requests sent at the same moment are handled one after the other and the
// limit of open requests holds.
const requesterSchema = new mongoose.Schema(
  { _id: { type: mongoose.Schema.Types.ObjectId, required: true }, sent: { type: Number, default: 0 } },
  { timestamps: false, autoIndex: false, autoCreate: false, collection: "blood_requesters" },
);

module.exports = mongoose.model("BloodRequester", requesterSchema);
