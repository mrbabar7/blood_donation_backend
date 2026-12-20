// New Request Lifecycle API (engine "v2"), mounted at /v2. Every route is behind
// sign-in and the REQUEST_LIFECYCLE_V2 switch (OFF by default: 404 until the owner
// enables it). Endpoints are added step by step in Phase 1.
const express = require("express");
const { protect } = require("../middlewares/authMiddleware");
const { isLifecycleV2Enabled } = require("../services/requestLifecycle/flag");

const router = express.Router();

// Which engine creates new requests for this user. Not behind the switch: it is
// how the app learns the switch is off. The app follows this answer only (TB-5).
router.get("/engine", protect, async (req, res) => {
  const on = await isLifecycleV2Enabled();
  res.status(200).json({ success: true, engine: on ? "v2" : "legacy" });
});

module.exports = router;
