const { SupportMessage, SupportConversation } = require("../models/supportMessageModel");
const { emitToAdmins } = require("../services/socketService");
const PlatformSettings = require("../models/platformSettingsModel");

// Consumer-facing support chat (mobile app: Help Center > Chat with support).
// Reads never include staff-only internal notes.
exports.getMyThread = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const [messages, conversation] = await Promise.all([
      SupportMessage.find({ userId, isInternalNote: { $ne: true } }).sort({ createdAt: 1 }),
      SupportConversation.findOne({ userId }).select("status").lean(),
    ]);
    res.status(200).json({ success: true, messages, resolved: conversation?.status === "resolved" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.sendMyMessage = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    // Admin switch (App Control): support chat can be paused without an app release.
    const cfg = await PlatformSettings.findOne().select("supportChatEnabled").lean();
    if (cfg && cfg.supportChatEnabled === false) {
      return res.status(403).json({ success: false, message: "Support chat is currently unavailable. Please try again later." });
    }
    const { text, subject } = req.body;
    const clean = typeof text === "string" ? text.trim() : "";
    if (!clean) return res.status(400).json({ success: false, message: "Message required." });
    if (clean.length > 4000) return res.status(400).json({ success: false, message: "Message is too long." });

    // A retry of a message that did arrive: answer with the stored one instead of sending it twice.
    const clientId = typeof req.body.clientId === "string" && req.body.clientId.length <= 64 && req.body.clientId ? req.body.clientId : undefined;
    const stored = clientId && (await SupportMessage.findOne({ userId, clientId }));
    if (stored) return res.status(200).json({ success: true, message: stored });

    const now = new Date();
    const existing = await SupportConversation.findOne({ userId }).select("waitingSince status");
    const update = {
      $set: {
        status: "open",
        lastMessageAt: now,
        lastMessagePreview: clean.slice(0, 140),
        lastSenderType: "user",
        resolvedAt: null,
        resolvedBy: "",
        // Keep the clock of the OLDEST unanswered message, not the newest one.
        waitingSince: existing && existing.waitingSince && existing.status === "open" ? existing.waitingSince : now,
        ...(subject ? { subject: String(subject).slice(0, 120) } : {}),
      },
      $inc: { unreadByAdmin: 1 },
      $setOnInsert: { userId },
    };
    const conversation = await SupportConversation.findOneAndUpdate({ userId }, update, {
      upsert: true,
      new: true,
    });
    let message;
    try {
      message = await SupportMessage.create({ userId, senderType: "user", senderName: req.user.name, text: clean, clientId });
    } catch (err) {
      // The same send arrived twice at the same moment: the other one stored it.
      if (err.code !== 11000) throw err;
      return res.status(200).json({ success: true, message: await SupportMessage.findOne({ userId, clientId }) });
    }

    // Live ping for every staff member currently signed in to the dashboard.
    emitToAdmins("support:new_message", {
      userId: String(userId),
      userName: req.user.name,
      message,
      conversation: {
        userId: String(userId),
        status: conversation.status,
        unreadByAdmin: conversation.unreadByAdmin,
        lastMessagePreview: conversation.lastMessagePreview,
        lastMessageAt: conversation.lastMessageAt,
        priority: conversation.priority,
        assignedName: conversation.assignedName,
      },
    });

    res.status(201).json({ success: true, message });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
