const mongoose = require("mongoose");

// One person's own view of one conversation: pinned, muted, archived, and the moment
// they cleared or deleted it. Nothing here affects the other participant, and no message
// is removed: clearing hides everything up to `clearedAt` for this person only.
// `key` names the conversation (services/chat/keys.js).
const chatStateSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    key: { type: String, required: true },
    pinnedAt: { type: Date, default: null },
    mutedUntil: { type: Date, default: null },
    archivedAt: { type: Date, default: null },
    // Messages up to clearedAt are hidden. hiddenAt also takes the conversation off the
    // list until a newer message arrives.
    clearedAt: { type: Date, default: null },
    hiddenAt: { type: Date, default: null },
    // What the two were before the last clear or delete, for a short Undo.
    undo: {
      type: new mongoose.Schema({ clearedAt: Date, hiddenAt: Date, until: Date }, { _id: false }),
      default: null,
    },
    // The last time this conversation's notification was sent; null once it was read.
    notifiedAt: { type: Date, default: null },
    // The last time it made a sound.
    alertedAt: { type: Date, default: null },
    // Counts up with every push about this conversation, so that a phone never replaces a
    // newer notification with an older one, whatever order they arrive in.
    notifySeq: { type: Number, default: 0 },
    // The last time this person's app said that it read the conversation.
    readAt: { type: Date, default: null },
  },
  { timestamps: true },
);

chatStateSchema.index({ userId: 1, key: 1 }, { unique: true });

module.exports = mongoose.model("ChatState", chatStateSchema);
