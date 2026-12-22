// Reporting a donor or seeker chat message (Professional Shared Chat, safety).
// Only the person who received the message can report it. The report goes into the
// same review queue as the automatic flags (admin > Chat monitor), with a copy of the
// text so the evidence survives a later deletion.
const mongoose = require("mongoose");
const Message = require("../models/messageModel");
const { ChatFlag } = require("../models/chatModerationModels");

const REASONS = ["harassment", "spam", "scam", "inappropriate", "privacy", "other"];

exports.reportMessage = async (req, res) => {
  try {
    const { requestId, messageId } = req.params;
    if (!mongoose.isValidObjectId(requestId) || !mongoose.isValidObjectId(messageId)) {
      return res.status(404).json({ success: false, code: "NOT_FOUND", message: "Message not found." });
    }
    const reason = String((req.body && req.body.reason) || "");
    const note = String((req.body && req.body.note) || "").trim().slice(0, 300);
    if (!REASONS.includes(reason)) return res.status(400).json({ success: false, code: "BAD_REASON", message: "Choose a reason." });
    if (reason === "other" && note.length < 5) return res.status(400).json({ success: false, code: "NOTE_REQUIRED", message: "Tell us what happened." });
    const m = await Message.findOne({ _id: messageId, requestId }).lean();
    if (!m || String(m.receiverId) !== String(req.user._id)) {
      return res.status(404).json({ success: false, code: "NOT_FOUND", message: "Message not found." });
    }
    const existing = await ChatFlag.findOne({ messageId: m._id, source: "user_report", reporterId: req.user._id }).select("_id").lean();
    if (existing) return res.status(200).json({ success: true, reported: true, duplicate: true });
    await ChatFlag.create({
      messageId: m._id,
      requestId: m.requestId,
      senderId: m.senderId,
      receiverId: m.receiverId,
      text: m.deletedForEveryone ? "" : m.text || (m.image ? "[photo]" : m.location ? "[location]" : ""),
      reasons: [`reported_${reason}`],
      severity: reason === "scam" || reason === "harassment" ? "high" : "medium",
      source: "user_report",
      reporterId: req.user._id,
      note,
    });
    try {
      await require("../services/adminNotificationService").notifyAdmins({
        title: "A chat message was reported",
        message: `A donor or seeker reported a message (${reason}).`,
        link: "/chat-monitor",
        category: "safety",
      });
    } catch (_) { /* best effort */ }
    return res.status(201).json({ success: true, reported: true });
  } catch (err) {
    console.error("chat report failed:", err.message);
    return res.status(500).json({ success: false, code: "SERVER_ERROR", message: "Couldn't send the report. Please try again." });
  }
};
