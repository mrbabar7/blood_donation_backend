const userModel = require("../../models/userMode");
const Block = require("../../models/blockModel");
const { Donor } = require("../../models/formModel");
const blocking = require("../../services/chat/blocking");
const { DELETED_NAME } = require("../../utils/deletedAccount");
const { readPrefs, pushEnabled, DEFAULT_PREFS } = require("../../utils/notificationPrefs");

const donorSwitch = (userId) => Donor.findOne({ userId }).select("pushNotificationsEnabled").lean();
const shape = (user, donor) => ({ notificationPrefs: { ...readPrefs(user), pushEnabled: pushEnabled(user, donor) } });

// GET /user/preferences
exports.getPreferences = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const [user, donor] = await Promise.all([userModel.findById(userId).select("notificationPrefs"), donorSwitch(userId)]);
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    res.status(200).json({ success: true, ...shape(user, donor) });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load preferences." });
  }
};

// PUT /user/preferences   { notificationPrefs?: {...} }
// Only known keys with valid values are written; anything else is ignored.
exports.updatePreferences = async (req, res) => {
  try {
    const $set = {};
    const prefs = req.body.notificationPrefs;
    if (prefs && typeof prefs === "object") {
      Object.keys(DEFAULT_PREFS).forEach((k) => {
        if (typeof prefs[k] === "boolean") $set[`notificationPrefs.${k}`] = prefs[k];
      });
    }
    if (Object.keys($set).length === 0) {
      return res.status(400).json({ success: false, message: "Nothing to update." });
    }
    const userId = req.user.id || req.user._id;
    if ("notificationPrefs.pushEnabled" in $set) {
      await Donor.updateOne({ userId }, { $set: { pushNotificationsEnabled: prefs.pushEnabled } });
    }
    const [user, donor] = await Promise.all([
      userModel.findByIdAndUpdate(userId, { $set }, { new: true }).select("notificationPrefs"),
      donorSwitch(userId),
    ]);
    res.status(200).json({ success: true, ...shape(user, donor) });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to save preferences." });
  }
};

// GET /user/blocked — people I have blocked (with a display name).
exports.listBlocked = async (req, res) => {
  try {
    const me = req.user.id || req.user._id;
    const rows = await Block.find({ blockerId: me }).sort({ createdAt: -1 }).lean();
    const ids = rows.map((r) => r.blockedId);
    const [users, donors] = await Promise.all([
      userModel.find({ _id: { $in: ids } }).select("name profilePicture").lean(),
      Donor.find({ userId: { $in: ids } }).select("userId fullName bloodType district").lean(),
    ]);
    const uMap = new Map(users.map((u) => [String(u._id), u]));
    const dMap = new Map(donors.map((d) => [String(d.userId), d]));
    const blocked = rows.map((r) => {
      const u = uMap.get(String(r.blockedId));
      const d = dMap.get(String(r.blockedId));
      return {
        userId: r.blockedId,
        name: (d && d.fullName) || (u ? u.name || "User" : DELETED_NAME),
        bloodType: d ? d.bloodType : null,
        city: d ? d.district : null,
        blockedAt: r.createdAt,
      };
    });
    res.status(200).json({ success: true, count: blocked.length, blocked });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load blocked users." });
  }
};

// POST /user/block/:userId
exports.blockUser = async (req, res) => {
  try {
    const me = String(req.user.id || req.user._id);
    const target = req.params.userId;
    if (!/^[a-f\d]{24}$/i.test(target)) return res.status(400).json({ success: false, message: "Invalid user." });
    if (target === me) return res.status(400).json({ success: false, message: "You can't block yourself." });
    if (!(await userModel.exists({ _id: target }))) return res.status(404).json({ success: false, message: "User not found." });
    await blocking.block(me, target);
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to block user." });
  }
};

// DELETE /user/block/:userId
exports.unblockUser = async (req, res) => {
  try {
    const me = req.user.id || req.user._id;
    if (!/^[a-f\d]{24}$/i.test(req.params.userId)) return res.status(400).json({ success: false, message: "Invalid user." });
    await blocking.unblock(me, req.params.userId);
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to unblock user." });
  }
};
