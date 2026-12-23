const User = require("../../models/userMode");
const { purgeUserSessions } = require("../../utils/sessionService");
const { langFor, sendTemplate } = require("../../email-sender/mailer");
const { localize } = require("../../utils/localizedMessages");

const deleteAccount = async (req, res) => {
  try {
    const userId = req.user._id;
    const user = await User.findById(userId);
    console.log("deletion process", user);
    if (!user) return res.status(404).json({ message: "User not found!" });

    // New Request Lifecycle (RL-51, Q-LOCK-6): refused while the user is part of a
    // commitment (Choose the Seeker to the final outcome); otherwise the user's open
    // new-engine cards end as Account Closed and the other party is notified.
    // Legacy requests are not touched. Without new-engine cards this changes nothing.
    const { closeAccountForUser } = require("../requestLifecycleController");
    const closure = await closeAccountForUser(userId);
    if (!closure.ok) {
      return res.status(409).json({
        success: false,
        code: "ACCOUNT_COMMITTED",
        cardId: closure.cardId || null,
        message: localize(req, "accountDeleteCommitted"),
      });
    }

    const { Donor } = require("../../models/formModel");
    await Donor.findOneAndDelete({ userId: userId });

    // Organization applications: drafts and their private files are deleted, and a
    // submitted application is withdrawn, so nothing stays under review for a closed account.
    await require("../../services/organizations/applications").closeForAccount(userId);

    await User.findByIdAndDelete(userId);
    await purgeUserSessions(userId);

    sendTemplate(user.email, "accountDeleted", { name: user.name, when: new Date() }, langFor(user, req));

    res.clearCookie("token");
    res.status(200).json({ success: true, message: "Account deleted." });
  } catch (error) {
    res.status(500).json({ message: "Server error" });
  }
};

module.exports = { deleteAccount };
