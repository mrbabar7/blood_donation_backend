const { DonationRequest, Donor } = require("../../models/formModel");
const userModel = require("../../models/userMode");
const RequestEvent = require("../../models/requestEventModel");
const { createNotification } = require("../notificationController");
const { emitStatus } = require("../../services/donationLifecycle/notify");
const { STATUS } = require("../../services/donationLifecycle/constants");

// DELETE /seeker/cancel-request/:donorId (path kept for existing app builds)
//
// Cancel Request on a Pending request -> Cancelled by Seeker (Request Lifecycle FD
// §9, T-04). The request used to be DELETED here, which destroyed its history; it is
// now kept with the final status `cancelled_by_seeker` (owner decision D-3). The
// change is a compare-and-set on status "pending", so a concurrent accept/reject or
// a double tap cannot both win.
exports.cancelRequest = async (req, res) => {
  try {
    const { donorId } = req.params;
    const seekerId = req.user.id || req.user._id;
    const now = new Date();

    const cancelled = await DonationRequest.findOneAndUpdate(
      { donorId, seekerId, status: STATUS.PENDING },
      { $set: { status: STATUS.CANCELLED_BY_SEEKER, cancelledAt: now } },
      { new: true, sort: { createdAt: -1 } },
    );

    if (!cancelled) {
      return res
        .status(404)
        .json({ success: false, message: "No pending request found" });
    }

    try {
      await RequestEvent.create({
        requestId: cancelled._id,
        type: "cancelled_by_seeker",
        actorUserId: seekerId,
        actorRole: "seeker",
        at: now,
        data: { previousStatus: STATUS.PENDING },
        eventKey: `cancel:${String(cancelled._id)}`,
      });
    } catch (err) {
      console.error("[cancelRequest] audit event failed:", err.message);
    }

    const seeker = await userModel.findById(seekerId);
    const donor = await Donor.findById(donorId).populate("userId");

    if (donor && donor.userId) {
      await createNotification({
        userId: donor.userId._id,
        title: "Blood Request Cancelled",
        category: "status",
        message: `${seeker ? seeker.name : "A seeker"} cancelled their blood request.`,
        link: "/(tabs)/home", // Donor dashboard is rendered by (tabs)/home based on role — see src/screens/DonorDashboard.tsx
        type: "request_cancelled",
        role: "donor",
        requestType: "direct",
        requestId: cancelled._id,
      });
    }

    // Both parties' open screens move the card out of Pending right away.
    emitStatus({
      request: cancelled,
      previousStatus: STATUS.PENDING,
      seekerUserId: seekerId,
      donorUserId: donor && donor.userId ? donor.userId._id : null,
    });

    res.status(200).json({
      success: true,
      message: "Request cancelled successfully and donor notified.",
    });
  } catch (error) {
    console.error("Cancel Request Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to cancel request",
      error: error.message,
    });
  }
};
