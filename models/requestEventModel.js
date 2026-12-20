const mongoose = require("mongoose");

// Append-only history of what happened to a blood request (Request Lifecycle FD §16:
// "full history is kept"). Phase 0 records user history actions (hide from list,
// cancel); the redesigned lifecycle engine will record every transition here.
//
//  - Rows are never updated or deleted by application code: the hooks below refuse
//    every update / delete query on this model.
//  - `eventKey` is optional and unique when present, so a retried action can never
//    write the same event twice (idempotency, FD §16 / Q-SYS-2).
const requestEventSchema = new mongoose.Schema(
  {
    requestId: { type: mongoose.Schema.Types.ObjectId, ref: "DonationRequest", required: true },
    type: { type: String, required: true, maxlength: 60 },
    actorUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    actorRole: { type: String, enum: ["seeker", "donor", "admin", "system"], required: true },
    at: { type: Date, required: true },
    data: { type: Object, default: {} },
    eventKey: { type: String, default: undefined },
  },
  { versionKey: false },
);

requestEventSchema.index({ requestId: 1, at: 1 });
requestEventSchema.index({ eventKey: 1 }, { unique: true, partialFilterExpression: { eventKey: { $type: "string" } } });

const refuse = function () {
  throw new Error("RequestEvent is append-only: updates and deletes are not allowed.");
};
for (const op of [
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "replaceOne",
  "findOneAndReplace",
  "deleteOne",
  "deleteMany",
  "findOneAndDelete",
]) {
  requestEventSchema.pre(op, refuse);
}
requestEventSchema.pre("save", function () {
  if (!this.isNew) throw new Error("RequestEvent is append-only: existing events cannot be changed.");
});

module.exports = mongoose.model("RequestEvent", requestEventSchema);
