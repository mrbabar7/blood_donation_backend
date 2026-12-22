// Service conversations between people and verified organizations (Professional Shared
// Chat). Donor and seeker chat stays on /chat.
const express = require("express");
const multer = require("multer");
const router = express.Router();
const { protect } = require("../middlewares/authMiddleware");
const { rateLimit } = require("../middlewares/rateLimitMiddleware");
const c = require("../controllers/conversationController");
const { ApplicationError } = require("../services/organizations/applications");
const { sendError } = require("../controllers/organizationController");

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
const optionalPhoto = (req, res, next) =>
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") return sendError(res, new ApplicationError(413, "FILE_TOO_LARGE", "Photos can be up to 5 MB."));
    return sendError(res, new ApplicationError(400, "BAD_UPLOAD", "Please send one photo."));
  });
const perUser = (name, max, windowMs) => rateLimit({ name, max, windowMs, keyFn: (req) => req.user && String(req.user._id || req.user.id) });

router.get("/", protect, c.inbox);
router.post("/open", protect, perUser("conv:open", 60, 60 * 1000), c.open);
router.get("/blocked-organizations", protect, c.blockedOrganizations);
router.post("/organizations/:orgId/block", protect, c.blockOrganization);
router.post("/organizations/:orgId/unblock", protect, c.unblockOrganization);
router.get("/organization/:orgId", protect, c.orgInbox);
router.get("/:id", protect, c.get);
router.get("/:id/messages", protect, c.messages);
router.post("/:id/messages", protect, perUser("conv:send", 40, 60 * 1000), optionalPhoto, c.send);
router.post("/:id/read", protect, c.read);
router.post("/:id/delivered", protect, c.delivered);
router.post("/:id/messages/:messageId/withdraw", protect, c.withdraw);
router.get("/:id/messages/:messageId/image", protect, perUser("conv:image", 120, 60 * 1000), c.image);
router.post("/:id/report", protect, perUser("conv:report", 10, 60 * 60 * 1000), c.report);

module.exports = router;
