// Reporting in a donor and seeker conversation: one message, or the person. Reports go to
// the review queue of the admin Chat monitor with a copy of the text, so the evidence
// survives a later deletion.
const { ChatFlag } = require("../../models/chatModerationModels");
const { ApplicationError } = require("../organizations/applications");

const REASONS = ["harassment", "spam", "scam", "inappropriate", "privacy", "other"];
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));

async function report(user, thread, { messageId = null, reason, note = "" } = {}) {
  const text = String(note || "").trim().slice(0, 300);
  if (!REASONS.includes(reason)) throw new ApplicationError(400, "BAD_REASON", "Choose a reason.");
  if (reason === "other" && text.length < 5) throw new ApplicationError(400, "NOTE_REQUIRED", "Tell us what happened.");
  const theirs = { ...thread.base, senderId: thread.other.userId, receiverId: user._id };
  // Reporting the person attaches their latest message, which staff read in context
  const m = messageId ? (isId(messageId) ? await thread.Model.findOne({ ...theirs, _id: messageId }).lean() : null) : await thread.Model.findOne(theirs).sort({ createdAt: -1 }).lean();
  if (!m) throw new ApplicationError(404, messageId ? "NOT_FOUND" : "NOTHING_TO_REPORT", messageId ? "Message not found." : "This person hasn't sent a message yet. Use Report a Problem on the request instead.");
  if (await ChatFlag.exists({ messageId: m._id, source: "user_report", reporterId: user._id })) return { reported: true, duplicate: true };
  await ChatFlag.create({
    messageId: m._id,
    requestId: m.requestId,
    senderId: m.senderId,
    receiverId: m.receiverId,
    text: m.text || (m.image ? "[photo]" : m.location ? "[location]" : ""),
    reasons: [`reported_${reason}`],
    severity: reason === "scam" || reason === "harassment" ? "high" : "medium",
    source: "user_report",
    reporterId: user._id,
    note: messageId ? text : `[Reported the person] ${text}`.trim(),
  });
  try {
    await require("../adminNotificationService").notifyAdmins({ title: "A chat message was reported", message: `A donor or seeker reported a ${messageId ? "message" : "person"} (${reason}).`, link: "/chat-monitor", category: "safety" });
  } catch (_) { /* best effort */ }
  return { reported: true };
}

module.exports = { report, REASONS };
