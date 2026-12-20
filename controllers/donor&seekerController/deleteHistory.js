// "Hide from My List" for one finished request, for whichever side the caller is on.
//
// SECURITY: this endpoint used to delete ANY request by id with no ownership check
// (DELETE /history/delete-request/:requestId). It now only hides the request from the
// caller's own list, and only if the caller is the request's seeker or donor. A
// request the caller is not part of answers 404, exactly like one that doesn't exist.
const history = require("../../services/requestHistory");

const MESSAGES = {
  NOT_FOUND: "Request not found",
  REQUEST_STILL_ACTIVE: "Only finished requests can be hidden",
};

const hide = async (req, res) => {
  try {
    const as = req.body && (req.body.as === "donor" || req.body.as === "seeker") ? req.body.as : req.query.as;
    const result = await history.hideForUser({
      requestId: req.params.requestId,
      userId: req.user.id || req.user._id,
      as: as === "donor" || as === "seeker" ? as : undefined,
    });
    if (!result.ok) {
      return res.status(result.status).json({ success: false, code: result.code, message: MESSAGES[result.code] });
    }
    res.status(200).json({
      success: true,
      hidden: true,
      side: result.side,
      alreadyHidden: !!result.alreadyHidden,
      message: "Request hidden from your list",
    });
  } catch (error) {
    console.error("Hide request error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// POST /history/requests/:requestId/hide   (new)
// DELETE /history/delete-request/:requestId (old path, same behaviour)
exports.hideRequest = hide;
exports.deleteHistory = hide;
