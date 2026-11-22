const mongoose = require("mongoose");
const { Donor } = require("../../models/formModel");
const User = require("../../models/userMode");
const BroadcastLog = require("../../models/broadcastLogModel");
const { createNotification } = require("../notificationController");
const { writeAuditLog } = require("./auditLogController");

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const AUDIENCES = ["all", "donors", "seekers"];

// Resolves the broadcast filter to the list of user ids that will receive it.
async function resolveRecipients({ audience = "donors", bloodType, city }) {
  const hasDonorFilter = (bloodType && bloodType !== "all") || (city && city !== "all");
  const donorFilter = {};
  if (bloodType && bloodType !== "all") donorFilter.bloodType = bloodType;
  if (city && city !== "all") donorFilter.district = new RegExp(`^${escapeRegex(city)}$`, "i");

  const bannedIds = await User.distinct("_id", { isBanned: true });
  const bannedSet = new Set(bannedIds.map(String));
  let ids;

  if (audience === "donors" || hasDonorFilter) {
    // Blood type / city only mean something for donors.
    const donors = await Donor.find(donorFilter).select("userId").lean();
    ids = donors.map((d) => String(d.userId));
  } else if (audience === "seekers") {
    const donorUserIds = await Donor.distinct("userId");
    ids = (await User.find({ _id: { $nin: donorUserIds } }).select("_id").lean()).map((u) => String(u._id));
  } else {
    ids = (await User.find().select("_id").lean()).map((u) => String(u._id));
  }
  return [...new Set(ids)].filter((id) => !bannedSet.has(id));
}

// POST /admin/broadcasts/preview — how many accounts would receive this.
exports.previewAudience = async (req, res) => {
  try {
    const audience = AUDIENCES.includes(req.body.audience) ? req.body.audience : "donors";
    const ids = await resolveRecipients({ audience, bloodType: req.body.bloodType, city: req.body.city });
    res.status(200).json({ success: true, recipientCount: ids.length });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/broadcasts/announcement — an ADMIN-composed push + in-app
// notification to a filtered slice of users. Delivery runs in the background in
// small batches so a large audience never blocks the request; the history row
// shows "sending" until it has finished.
exports.sendAnnouncement = async (req, res) => {
  try {
    const title = String(req.body.title || "").trim().slice(0, 80);
    const message = String(req.body.message || "").trim().slice(0, 500);
    const { bloodType = "all", city = "all", link } = req.body;
    const audience = AUDIENCES.includes(req.body.audience) ? req.body.audience : "donors";
    if (!title || !message) {
      return res.status(400).json({ success: false, message: "Title and message are required." });
    }

    const ids = await resolveRecipients({ audience, bloodType, city });
    if (ids.length === 0) {
      return res.status(400).json({ success: false, message: "No one matches this audience, so nothing was sent." });
    }

    const log = await BroadcastLog.create({
      title, message, audience, bloodType, city, link: link || "",
      recipientCount: ids.length, status: "sending",
      sentBy: req.admin.name, sentById: req.admin._id,
    });

    await writeAuditLog({
      actorId: req.admin._id,
      actorName: req.admin.name,
      action: `Sent broadcast "${title}" to ${ids.length} account(s)`,
      category: "broadcast",
    });

    res.status(201).json({ success: true, recipientCount: ids.length, broadcast: log });

    // ---- background delivery (after the response) ----
    setImmediate(async () => {
      let failed = 0;
      const BATCH = 25;
      for (let i = 0; i < ids.length; i += BATCH) {
        const slice = ids.slice(i, i + BATCH);
        const results = await Promise.allSettled(
          slice.map((userId) => createNotification({ userId, title, message, link: link || "/(tabs)/home" }))
        );
        failed += results.filter((r) => r.status === "rejected").length;
      }
      try {
        await BroadcastLog.updateOne({ _id: log._id }, { $set: { status: "sent", failedCount: failed } });
      } catch (e) {
        console.error("Broadcast log update failed:", e.message);
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/broadcasts?limit=
exports.listBroadcasts = async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
    const broadcasts = await BroadcastLog.find().sort({ createdAt: -1 }).limit(limit).lean();
    res.status(200).json({ success: true, broadcasts });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
