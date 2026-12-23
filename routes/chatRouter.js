const express = require("express");
const router = express.Router();
const { protect } = require("../middlewares/authMiddleware");
const {
  getMessages,
  sendMessage,
  getConversations,
  markThreadRead,
  getUserMessages,
  updateLiveLocation,
  stopLiveLocation,
  deleteConversation,
  deleteMessage,
  reactToMessage,
} = require("../controllers/chatController");

router.get("/conversations", protect, getConversations);
router.get("/user/:otherUserId/messages", protect, getUserMessages);
router.delete("/user/:otherUserId", protect, deleteConversation);
router.get("/:requestId/messages", protect, getMessages);
router.get("/:requestId/context", protect, require("../controllers/chatContextController").getContext);
router.get("/:requestId/image/:key", protect, require("../controllers/chatContextController").getImage);
router.post("/:requestId/messages", protect, sendMessage);
router.post("/:requestId/mark-read", protect, markThreadRead);
router.patch(
  "/:requestId/messages/:messageId/location",
  protect,
  updateLiveLocation,
);
router.post(
  "/:requestId/messages/:messageId/stop-location",
  protect,
  stopLiveLocation,
);
router.delete("/:requestId/messages/:messageId", protect, deleteMessage);
// Report a message you received (goes to admin > Chat monitor).
router.post("/:requestId/messages/:messageId/report", protect, require("../controllers/chatReportController").reportMessage);
router.post(
  "/:requestId/messages/:messageId/reaction",
  protect,
  reactToMessage,
);

module.exports = router;
