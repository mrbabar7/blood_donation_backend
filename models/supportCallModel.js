const mongoose = require("mongoose");

// A call from an app user to the support team (in-app voice, WebRTC). Distinct from models/callModel.js,
// which is user <-> user and tied to a blood request. One document per call attempt.
const supportCallSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    userName: { type: String, default: "" },
    userRole: { type: String, enum: ["donor", "seeker"], default: "seeker" },
    status: { type: String, enum: ["ringing", "active", "completed", "missed", "cancelled"], default: "ringing", index: true },
    startedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true }, // ring window; sweeper marks unanswered calls "missed"
    answeredAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    durationSeconds: { type: Number, default: 0 },
    waitSeconds: { type: Number, default: 0 }, // how long the caller waited before an agent picked up
    agentId: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
    agentName: { type: String, default: "" },
    // Live signalling routes (not meant for display).
    userSocketId: { type: String, default: "" },
    agentSocketId: { type: String, default: "" },
    // Renewed while the agent's dashboard is connected. A live call that stops being renewed
    // (its server stopped) is closed, so its agent does not stay busy forever.
    agentSeenAt: { type: Date, default: null },
    endReason: { type: String, default: "" }, // ended | caller_cancelled | no_answer | no_agents | agent_disconnected | ...
    // The caller removed it from their own call history. Staff still see it.
    hiddenForUser: { type: Boolean },
    // Filled in by the agent after the call.
    notes: { type: String, default: "", maxlength: 2000 },
    disposition: { type: String, enum: ["", "resolved", "follow_up", "escalated", "no_issue", "other"], default: "" },
    tags: { type: [String], default: [] },
  },
  { timestamps: true }
);
supportCallSchema.index({ createdAt: -1 });
supportCallSchema.index({ status: 1, expiresAt: 1 });
// Support calls screen: the missed-call (callback) queue, "only my calls", and one caller's history.
supportCallSchema.index({ status: 1, disposition: 1 });
supportCallSchema.index({ agentId: 1, createdAt: -1 });
supportCallSchema.index({ userId: 1, createdAt: -1 });
// An agent can be on one call at a time, even when two tabs or two servers answer at once.
supportCallSchema.index({ agentId: 1 }, { unique: true, partialFilterExpression: { status: "active" }, name: "one_live_call_per_agent" });

module.exports = mongoose.model("SupportCall", supportCallSchema);
