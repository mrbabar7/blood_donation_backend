// Request history is never deleted by users (owner decision D-3). These two endpoints
// keep their old paths so existing app builds keep working, but they now HIDE the
// seeker's finished requests from the seeker's own list (services/requestHistory.js).
const history = require("../../services/requestHistory");

const MESSAGES = {
  NOT_FOUND: "Request not found",
  REQUEST_STILL_ACTIVE: "Only finished requests can be hidden",
  ONLY_FINISHED: "Only finished request history can be hidden",
};

// DELETE /seeker/delete-request/:requestId  -> Hide from My List (seeker side)
exports.deleteSingleRequest = async (req, res) => {
  try {
    const result = await history.hideForUser({
      requestId: req.params.requestId,
      userId: req.user.id || req.user._id,
      as: "seeker",
    });
    if (!result.ok || result.side !== "seeker") {
      // A donor-side match is not this seeker's request: same answer as "not found".
      const code = result.ok ? "NOT_FOUND" : result.code;
      return res.status(result.ok ? 404 : result.status).json({ success: false, code, message: MESSAGES[code] });
    }
    res.status(200).json({ success: true, hidden: true, message: "Request hidden from your list" });
  } catch (error) {
    console.error("Hide request error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// DELETE /seeker/clear-history/:status  -> hide every finished request with that status
exports.clearRequestHistory = async (req, res) => {
  try {
    const result = await history.hideAllForSeeker({
      seekerId: req.user.id || req.user._id,
      status: req.params.status,
    });
    if (!result.ok) {
      return res.status(result.status).json({ success: false, code: result.code, message: MESSAGES[result.code] });
    }
    res.status(200).json({
      success: true,
      message: `${req.params.status} history hidden from your list`,
      hiddenCount: result.hidden,
      // Kept for older app builds that read this field; nothing is deleted.
      deletedCount: 0,
    });
  } catch (error) {
    console.error("Hide history error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};
