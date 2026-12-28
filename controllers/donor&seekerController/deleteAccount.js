const User = require("../../models/userMode");
const { langFor, sendTemplate } = require("../../email-sender/mailer");
const { localize } = require("../../utils/localizedMessages");

const deleteAccount = async (req, res) => {
  try {
    const userId = req.user._id;
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: "User not found!" });

    const done = await require("../../services/accountDeletion").deleteAccount(user, { sessionId: req.sessionId });
    if (!done.ok) return res.status(409).json({ success: false, code: done.code, cardId: done.cardId, message: localize(req, done.messageKey) });

    sendTemplate(user.email, "accountDeleted", { name: user.name, when: new Date() }, langFor(user, req));

    res.clearCookie("token");
    res.status(200).json({ success: true, message: "Account deleted." });
  } catch (error) {
    res.status(500).json({ message: "Server error" });
  }
};

module.exports = { deleteAccount };
