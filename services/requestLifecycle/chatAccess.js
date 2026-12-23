// Who may read and write a request's chat (and call), for both engines (blocker TB-2).
//  - Legacy requests keep today's status lists exactly
//    (services/donationLifecycle/constants.js CHAT_READABLE / CHAT_WRITABLE).
//  - New-engine cards follow FD 5.3 through the state machine: no chat before
//    Accept or while held Donor Busy; open while active; read-only once final.
// Calls follow the chat: a call can start only while the chat is writable.
const C = require("../donationLifecycle/constants");
const sm = require("./stateMachine");

function chatAccess(request) {
  if (!request) return { read: false, write: false };
  if (request.engine === "v2") {
    if (!request.lc) return { read: false, write: false };
    const state = sm.chatState(request.lc);
    return { read: state !== "none", write: state === "open" };
  }
  return {
    read: C.CHAT_READABLE_STATUSES.includes(request.status),
    write: C.CHAT_WRITABLE_STATUSES.includes(request.status),
  };
}

module.exports = { chatAccess };
