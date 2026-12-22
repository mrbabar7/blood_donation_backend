const mongoose = require("mongoose");

// One message in a service conversation (conversationModel.js). Messages are never
// edited; a sender can withdraw one, which keeps a tombstone so the history stays
// complete. `clientId` makes sending idempotent: a retry of the same send returns the
// message already saved instead of storing it twice.
const TYPES = ["text", "image", "location"];

const messageSchema = new mongoose.Schema(
  {
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: "Conversation", required: true },
    clientId: { type: String, required: true, maxlength: 64 },
    side: { type: String, enum: ["user", "org"], required: true },
    senderId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    // Identity as shown at the time of sending (names and roles can change later).
    senderName: { type: String, default: "" },
    senderRole: { type: String, default: "" },
    branchName: { type: String, default: "" },
    type: { type: String, enum: TYPES, default: "text" },
    text: { type: String, default: "", maxlength: 2000 },
    image: {
      type: new mongoose.Schema(
        {
          provider: String,
          publicId: String,
          format: String,
          mimeType: String,
          bytes: Number,
          width: Number,
          height: Number,
        },
        { _id: false },
      ),
      default: undefined,
    },
    location: {
      type: new mongoose.Schema({ latitude: Number, longitude: Number, label: { type: String, default: "" } }, { _id: false }),
      default: undefined,
    },
    // When the other side's app received it, and when the other side read it.
    deliveredAt: { type: Date, default: null },
    readAt: { type: Date, default: null },
    withdrawnAt: { type: Date, default: null },
  },
  { timestamps: true },
);

messageSchema.index({ conversationId: 1, createdAt: -1, _id: -1 });
messageSchema.index({ conversationId: 1, senderId: 1, clientId: 1 }, { unique: true });

module.exports = mongoose.model("ConversationMessage", messageSchema);
module.exports.TYPES = TYPES;
