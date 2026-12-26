// The live side of chat: socket events, who is connected and who is looking at a
// conversation. Tests replace these with setLive().
const socket = () => require("../socketService");

const defaults = {
  emit: (userId, event, payload) => {
    try {
      socket().emitToUser(String(userId), event, payload);
    } catch (_) { /* socket server not running (tests, scripts) */ }
  },
  isConnected: async (userId) => socket().isUserConnectedAsync(String(userId)),
  isViewing: async (userId, key) => {
    if (await socket().isUserViewingChat(String(userId), key)) return true;
    // App versions before the shared chat join a room per blood request
    return key[0] === "r" && socket().isUserInChatRoomAsync(String(userId), key.slice(2));
  },
};
let current = { ...defaults };

module.exports = {
  emit: (...a) => current.emit(...a),
  isConnected: (...a) => Promise.resolve(current.isConnected(...a)).catch(() => false),
  isViewing: (...a) => Promise.resolve(current.isViewing(...a)).catch(() => false),
  setLive: (over) => {
    current = { ...defaults, ...(over || {}) };
  },
};
