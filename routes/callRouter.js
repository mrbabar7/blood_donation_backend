const express = require("express");
const router = express.Router();
const { protect } = require("../middlewares/authMiddleware");
const { rateLimit } = require("../middlewares/rateLimitMiddleware");
const { callKeyOrLogin } = require("../services/callDevices");
const c = require("../controllers/callController");

const perUser = (name, max) => rateLimit({ name: `calls:${name}`, windowMs: 60_000, max, keyFn: (req) => String(req.user._id) });

router.all("/internal/tick", c.tick);
router.get("/history", protect, c.getHistory);
router.get("/ice-config", protect, c.getIceConfig);
router.post("/device", protect, perUser("device", 30), c.registerDevice);
router.get("/missed", callKeyOrLogin, c.getMissed);
router.post("/missed/seen", callKeyOrLogin, c.missedSeen);
router.post("/", protect, perUser("start", 10), c.startCall);
// Also used by the notification while the app is closed (see services/callDevices.js)
router.get("/:id/state", callKeyOrLogin, c.getState);
router.post("/:id/ringing", callKeyOrLogin, c.ringing);
router.post("/:id/accept", callKeyOrLogin, c.accept);
router.post("/:id/decline", callKeyOrLogin, c.decline);
router.post("/:id/end", callKeyOrLogin, c.end);
router.post("/:id/connected", protect, c.connected);
router.delete("/", protect, c.hideAll);
router.delete("/:id", protect, c.hideCall);

module.exports = router;
