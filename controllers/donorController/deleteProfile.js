const { Donor } = require("../../models/formModel");
const userModel = require("../../models/userMode");
const { langFor, sendTemplate } = require("../../email-sender/mailer");
const { isResting } = require("../../utils/availabilitySwitch");
const { localize } = require("../../utils/localizedMessages");

const deleteProfile = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const user = await userModel.findById(userId);

    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    // Refused while the donor is committed to a request; otherwise their open cards end
    // and those seekers are told, as when the whole account is deleted (RL-51).
    const { closeAccountForUser } = require("../requestLifecycleController");
    const closure = await closeAccountForUser(userId, { donorOnly: true });
    if (!closure.ok) {
      return res.status(409).json({
        success: false,
        code: "ACCOUNT_COMMITTED",
        cardId: closure.cardId || null,
        message: localize(req, "donorProfileDeleteCommitted"),
      });
    }

    const donor = await Donor.findOneAndDelete({ userId });
    // The main push switch stays as it was, now on the account
    if (donor) await userModel.updateOne({ _id: userId }, { $set: { "notificationPrefs.pushEnabled": donor.pushNotificationsEnabled !== false } });
    // The 90 days follow the person, not the profile
    if (isResting(donor)) {
      await userModel.updateOne({ _id: userId }, { $set: { donorRest: { until: donor.nextAvailableDate, lastDonationDate: donor.lastDonationDate } } });
    }

    sendTemplate(user.email, "donorRemoved", { name: user.name }, langFor(user, req));
    res.json({ success: true, message: "Donor profile deleted successfully" });
  } catch (err) {
    console.error("Delete Profile Error:", err);
    res
      .status(500)
      .json({ success: false, error: "Server error during deletion" });
  }
};

module.exports = { deleteProfile };
