const express = require("express");
const router = express.Router();
const { protect } = require("../middlewares/authMiddleware");
const {
  getMessages,
  sendMessage,
  getConversations,
  markThreadRead,
  updateLiveLocation,
  stopLiveLocation,
  deleteConversation,
  deleteMessage,
  reactToMessage,
} = require("../controllers/chatController");

router.get("/conversations", protect, getConversations);
router.delete("/user/:otherUserId", protect, deleteConversation);
router.get("/:requestId/messages", protect, getMessages);
router.get("/:requestId/image/:key", protect, require("../controllers/chatImageController").getImage);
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
