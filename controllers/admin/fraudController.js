const { Donor, DonationRequest } = require("../../models/formModel");
const { writeAuditLog } = require("./auditLogController");

// GET /admin/fraud — real detection queries against real data. Two notes:
// 1. CNIC-based duplicate detection isn't possible — the Donor schema doesn't
//    collect a CNIC field (the mobile registration form never asks for one).
//    This uses mobileNumber duplicates as the real proxy signal instead.
// 2. A possible no-show is a donor whose confirmed arrangement ended as Donation Not
//    Started or Donation Not Completed in the last 90 days. It is a prompt to look,
//    not a finding: the request's own timeline says who reported what.
exports.getFraudOverview = async (req, res) => {
  try {
    const duplicatePhones = await Donor.aggregate([
      { $group: { _id: "$mobileNumber", count: { $sum: 1 }, donors: { $push: { id: "$_id", name: "$fullName" } } } },
      { $match: { count: { $gt: 1 } } },
    ]).allowDiskUse(true); // groups every donor by phone: let big collections spill to disk instead of failing at 100 MB

    const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const noShows = await DonationRequest.find({ engine: "v2", "lc.final.status": { $in: ["donation_not_started", "donation_not_completed"] }, "lc.final.at": { $gte: since } })
      .sort({ "lc.final.at": -1 })
      .populate("donorId", "fullName")
      .limit(20);

    const flaggedDonors = await Donor.find({ isFlagged: true }).select("fullName flagReason district").limit(200).lean(); // bounded

    res.status(200).json({
      success: true,
      duplicatePhoneGroups: duplicatePhones,
      possibleNoShows: noShows.map((r) => ({ id: r._id, donorName: r.donorId?.fullName, bloodType: r.requestedBloodType, acceptedAt: r.lc.acceptedAt || r.updatedAt })),
      flaggedDonors,
      note: "Duplicate detection uses phone number, not CNIC — no CNIC field is collected at registration yet. Possible no-shows are confirmed arrangements that ended as Donation Not Started or Donation Not Completed in the last 90 days.",
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/fraud/merge — merges donor B into donor A: reassigns B's requests
// to A, deletes B. A real, consequential action.
exports.mergeDonors = async (req, res) => {
  try {
    const { keepId, removeId } = req.body;
    if (!keepId || !removeId) return res.status(400).json({ success: false, message: "keepId and removeId are required." });

    // An open card holds the donor's commitment and reminders; it must end first.
    if (await DonationRequest.exists({ engine: "v2", donorId: removeId, "lc.final.status": null })) {
      return res.status(409).json({ success: false, code: "DONOR_HAS_OPEN_REQUESTS", message: "The account you are removing still has open requests. Wait until they end, then merge." });
    }
    await DonationRequest.updateMany({ donorId: removeId }, { donorId: keepId });
    const removed = await Donor.findByIdAndDelete(removeId);
    require("../../utils/ttlCache").invalidate("admin:fraud"); // the cached fraud overview is now out of date

    await writeAuditLog({
      actorId: req.admin._id, actorName: req.admin.name,
      action: `Merged duplicate donor account (${removed?.fullName || removeId}) into ${keepId}`, category: "donors",
    });

    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
