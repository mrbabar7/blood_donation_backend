// ============================================================================
// Chat storage cleanup — DISABLED (December 2026, data-integrity fix P-2).
//
// This module used to permanently delete chat history:
//   D1 seekerController/completeDonation.js — on donation completion,
//   D2 services/chatCleanupCron.js         — daily, for requests still active
//                                            3 days after "I have donated",
//   D3 chatController.deleteConversation   — "delete for everyone",
//   (D4, single image messages, was in chatController.deleteMessage).
// Each removed every Message document (sender, receiver, timestamps) and the
// stored images, with no backup. That conflicts with the Request Lifecycle
// baseline (§5.3: final statuses make the chat READ-ONLY, history kept).
//
// All callers have been changed, and as a second line of defence these
// functions no longer delete anything: they log the attempt and return 0.
// Any future deletion must come from a separate retention job driven by an
// approved legal/data-retention policy (with legal hold and an audit record),
// never from the donation lifecycle.
// ============================================================================

const logBlocked = (fn, detail) => {
  console.warn(
    JSON.stringify({
      evt: "chat_hard_delete_blocked",
      at: new Date().toISOString(),
      fn,
      ...detail,
    }),
  );
};

const purgeMessagesForRequests = async (requestIds) => {
  logBlocked("purgeMessagesForRequests", {
    requestIds: (requestIds || []).map(String).slice(0, 50),
  });
  return 0;
};

const purgeMessagesForRequest = async (requestId) => {
  logBlocked("purgeMessagesForRequest", { requestId: String(requestId) });
  return 0;
};

// Kept so any stale import cannot crash; it deletes nothing, stamps nothing
// and sends no "chat deleted" notification.
const deleteChatForRequest = async (request, reason) => {
  logBlocked("deleteChatForRequest", {
    requestId: request && request._id ? String(request._id) : undefined,
    reason,
  });
};

module.exports = { purgeMessagesForRequest, purgeMessagesForRequests, deleteChatForRequest };
