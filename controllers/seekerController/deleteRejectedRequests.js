// DELETE /seeker/delete-rejected: kept for older app builds. Rejected requests are no
// longer deleted (owner decision D-3); they are hidden from the seeker's own list.
const history = require("../../services/requestHistory");

exports.deleteRejectedRequests = async (req, res) => {
  try {
    const result = await history.hideAllForSeeker({ seekerId: req.user.id || req.user._id, status: "rejected" });
    res.status(200).json({ success: true, message: "Rejected requests hidden from your list", hiddenCount: result.hidden || 0 });
  } catch (error) {
    console.error("Hide rejected requests error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};
