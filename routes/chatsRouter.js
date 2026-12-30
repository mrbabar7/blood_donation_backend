// The shared chat: every conversation of the signed-in person, whatever it is about.
// `:key` names a conversation from one side (services/chat/keys.js).
const express = require("express");
const multer = require("multer");
const router = express.Router();
const { protect } = require("../middlewares/authMiddleware");
const { rateLimit } = require("../middlewares/rateLimitMiddleware");
const { callKeyOrLogin } = require("../services/callDevices");
const c = require("../controllers/chatsController");
const { ApplicationError } = require("../services/organizations/applications");
const { sendError } = require("../controllers/organizationController");

const MINUTE = 60 * 1000;
const limit = (name, max, windowMs = MINUTE) =>
  rateLimit({ name: `chats:${name}`, max, windowMs, keyFn: (req) => req.user && String(req.user._id || req.user.id), message: "You're doing that too quickly. Please wait a moment." });

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 12 } });
const optionalPhoto = (req, res, next) =>
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") return sendError(res, new ApplicationError(413, "FILE_TOO_LARGE", "Photos can be up to 5 MB."));
    return sendError(res, new ApplicationError(400, "BAD_UPLOAD", "Please send one photo."));
  });

// Also used by the phone's notifications while the app is closed, with the key of its session
router.get("/notifications", callKeyOrLogin, limit("notifications", 30), c.notifications);
router.post("/:key/delivered", callKeyOrLogin, limit("read", 120), c.delivered);

router.use(protect);
router.get("/", limit("list", 120), c.list);
router.get("/summary", limit("summary", 120), c.summary);
router.get("/:key", limit("get", 120), c.get);
router.delete("/:key", limit("change", 60), c.removeConversation);
router.get("/:key/messages", limit("messages", 120), c.messages);
router.post("/:key/messages", limit("send", 30), optionalPhoto, c.send);
router.patch("/:key/messages/:id", limit("change", 60), c.edit);
router.delete("/:key/messages/:id", limit("change", 60), c.remove);
router.put("/:key/messages/:id/reaction", limit("change", 60), c.react);
router.get("/:key/messages/:id/image", limit("image", 240), c.image);
router.patch("/:key/messages/:id/location", limit("live", 60), c.moveLive);
router.post("/:key/messages/:id/stop-location", limit("change", 60), c.stopLive);
router.post("/:key/read", limit("read", 120), c.read);
router.patch("/:key/state", limit("change", 60), c.state);
router.post("/:key/clear", limit("change", 60), c.clear);
router.post("/:key/block", limit("block", 20, 10 * MINUTE), c.block);
router.delete("/:key/block", limit("block", 20, 10 * MINUTE), c.unblock);
router.post("/:key/report", limit("report", 10, 60 * MINUTE), c.report);

module.exports = router;
