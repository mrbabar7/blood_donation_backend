const User = require("../../models/userMode");
const { SupportConversation } = require("../../models/supportMessageModel");
const { Donor, DonationRequest } = require("../../models/formModel");
const OrganizationApplication = require("../../models/organizationApplicationModel");
const { OLD_APPLICATIONS } = require("../../services/bloodBank/oldRecords");
const PlatformSettings = require("../../models/platformSettingsModel");
const { ChatFlag } = require("../../models/chatModerationModels");
const SupportCall = require("../../models/supportCallModel");

// GET /admin/live — the small, cheap set of counters the dashboard polls every
// ~20 s (sidebar badges, the live strip, the bell). Every value is a plain count.
const { cached } = require("../../utils/ttlCache");
const LIVE_TTL_MS = Number(process.env.ADMIN_LIVE_CACHE_MS) || 4000;

// 14 count queries, identical for every admin. Computed once per few seconds no matter how many dashboards are
// open (single-flight), instead of once per admin per poll. Action-driven changes (new verification, support
// message, chat flag...) clear it immediately via services/adminRealtime.js.
async function computeLive() {
  {
    const settings = await PlatformSettings.findOne().select("criticalRequestAlertMinutes maintenanceMode").lean();
    const alertCutoff = new Date(Date.now() - (settings?.criticalRequestAlertMinutes ?? 15) * 60000);

    const [openFlags, missedCalls, liveCalls, onlineUsers, onlineDonors, openChats, unreadChats, pendingVerification, pendingBloodBanks, pendingOthers, waitingRequests, staleRequests, newUsersToday] = await Promise.all([
      ChatFlag.countDocuments({ status: "open" }),
      SupportCall.countDocuments({ status: "missed", disposition: "" }),
      SupportCall.countDocuments({ status: { $in: ["ringing", "active"] } }),
      User.countDocuments({ isOnline: true }),
      Donor.countDocuments({ isOnline: true }),
      SupportConversation.countDocuments({ status: "open" }),
      SupportConversation.countDocuments({ unreadByAdmin: { $gt: 0 } }),
      OrganizationApplication.countDocuments({ status: "submitted", $nor: [OLD_APPLICATIONS] }),
      // The Blood Banks menu: to be reviewed, or waiting for the second person.
      OrganizationApplication.countDocuments({ type: "bloodbank", $or: [{ status: "submitted" }, { status: "in_review", "review.approval.requestedBy": { $ne: null } }], $nor: [OLD_APPLICATIONS] }),
      OrganizationApplication.countDocuments({ status: "submitted", type: { $ne: "bloodbank" } }),
      DonationRequest.countDocuments({ engine: "v2", "lc.final.status": null, "lc.stage": "pending" }),
      DonationRequest.countDocuments({ engine: "v2", "lc.final.status": null, "lc.stage": "pending", createdAt: { $lt: alertCutoff } }),
      User.countDocuments({ createdAt: { $gte: new Date(Date.now() - 24 * 3600 * 1000) } }),
    ]);

    return {
      success: true,
      live: {
        onlineUsers, onlineDonors, openChats, unreadChats, pendingVerification, pendingBloodBanks, pendingOthers,
        openFlags, missedCalls, liveCalls,
        waitingRequests, staleRequests, newUsersToday,
        maintenanceMode: !!settings?.maintenanceMode,
        at: new Date().toISOString(),
      },
    };
  }
}

exports.getLive = async (req, res) => {
  try {
    res.status(200).json(await cached("admin:live", LIVE_TTL_MS, computeLive));
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
