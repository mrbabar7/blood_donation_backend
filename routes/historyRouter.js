const express = require("express");
const router = express.Router();
const { protect } = require("../middlewares/authMiddleware");
// Unsupported app builds may read but not act on requests (owner decision D-5).
const { requireSupportedAppVersion } = require("../middlewares/requestActionVersionGate");
const {
  getActivityHistory,
} = require("../controllers/donor&seekerController/historyData");
const {
  deleteHistory,
  hideRequest,
} = require("../controllers/donor&seekerController/deleteHistory");

router.get("/activity-history", protect, getActivityHistory);
// "Hide from My List": never deletes the request (owner decision D-3). The old
// DELETE path is kept for existing app builds and behaves the same way.
router.post("/requests/:requestId/hide", protect, requireSupportedAppVersion, hideRequest);
router.delete("/delete-request/:requestId", protect, requireSupportedAppVersion, deleteHistory);

module.exports = router;
