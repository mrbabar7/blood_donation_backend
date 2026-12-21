// "Report a Problem" on a new-engine card (RL-95, Q-BTN-5 to 7): files a ticket in
// the existing Support Inbox, linked to the card. It never changes the card. The
// user's one support conversation is reused (one per user), opened and flagged.
function createSupportTickets({ models, emitToAdmins } = {}) {
  const deps = () => ({
    ...(models || require("../../models/supportMessageModel")),
    emit: emitToAdmins || require("../socketService").emitToAdmins,
  });

  async function fileTicket({ userId, userName, cardId, role, stage, finalStatus, text, now = new Date() }) {
    const { SupportMessage, SupportConversation, emit } = deps();
    const label = finalStatus || stage || "";
    const body = `[Report a Problem · request ${String(cardId).slice(-6).toUpperCase()} · ${role} · ${label}]\n${text}`;
    const existing = await SupportConversation.findOne({ userId }).select("waitingSince status priority").lean();
    const conversation = await SupportConversation.findOneAndUpdate(
      { userId },
      {
        $set: {
          status: "open",
          lastMessageAt: now,
          lastMessagePreview: body.slice(0, 140),
          lastSenderType: "user",
          resolvedAt: null,
          resolvedBy: "",
          waitingSince: existing && existing.waitingSince && existing.status === "open" ? existing.waitingSince : now,
          // A request problem is at least "high"; an urgent conversation stays urgent.
          ...(!existing || ["low", "normal"].includes(existing.priority) ? { priority: "high" } : {}),
        },
        $inc: { unreadByAdmin: 1 },
        $addToSet: { tags: "request_problem", cardIds: cardId },
        $setOnInsert: { userId },
      },
      { upsert: true, new: true },
    );
    const message = await SupportMessage.create({
      userId,
      senderType: "user",
      senderName: userName || "User",
      text: body,
      kind: "problem_report",
      cardId,
    });
    try {
      emit("support:new_message", {
        userId: String(userId),
        userName: userName || "User",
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
    } catch (_) {
      /* the inbox refresh still shows it */
    }
    return { ticketId: String(message._id) };
  }

  return { fileTicket };
}

module.exports = { createSupportTickets };
