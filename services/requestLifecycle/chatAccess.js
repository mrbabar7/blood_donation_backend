// Who may read and write a request's chat (and call).
//  - Requests made before this lifecycle: the conversation can be read, not continued.
//  - Cards follow FD 5.3 through the state machine: no chat before
//    Accept or while held Donor Busy; open while active; read-only once final.
// Calls follow the chat: a call can start only while the chat is writable.
const { CHAT_READABLE, isEarlier } = require("./earlierRequests");
const sm = require("./stateMachine");

function chatAccess(request) {
  if (!request) return { read: false, write: false };
  if (isEarlier(request)) return { read: CHAT_READABLE.includes(request.status), write: false };
  if (!request.lc) return { read: false, write: false };
  const state = sm.chatState(request.lc);
  return { read: state !== "none", write: state === "open" };
}

module.exports = { chatAccess };
