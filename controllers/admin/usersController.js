const mongoose = require("mongoose");
const User = require("../../models/userMode");
const Session = require("../../models/sessionModel");
const Notification = require("../../models/notificationModel");
const { SupportConversation } = require("../../models/supportMessageModel");
const { Donor, DonationRequest } = require("../../models/formModel");
const { CARDS, STATUS_KEY } = require("../../services/requestLifecycle/queries");
const { revokeAllForUser } = require("../../utils/sessionService");
const { createNotification } = require("../notificationController");
const { emitToUser } = require("../../services/socketService");
const { writeAuditLog } = require("./auditLogController");

const isId = (v) => mongoose.isValidObjectId(v);
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Never send credentials, OTPs or push secrets to the browser.
const { cached } = require("../../utils/ttlCache");

// Builds the $or for the Users search box.
// A "contains" case-insensitive regex can't use an index, so it scans every user. The one case that is safe to
// speed up without changing results: a pasted email address ("name@host", '@' not at the start). Emails are stored
// lowercase and the email field is uniquely indexed, so an anchored prefix match uses the index. Everything else
// keeps the original "contains" behaviour on name / email / phone exactly as before.
function buildUserSearch(q) {
  const term = String(q || "").trim().slice(0, 80);
  if (!term) return null;
  if (term.indexOf("@") > 0) return [{ email: new RegExp("^" + escapeRegex(term.toLowerCase())) }];
  const rx = new RegExp(escapeRegex(term), "i");
  return [{ name: rx }, { email: rx }, { phone: rx }];
}

const SAFE_FIELDS = "name email phone profilePicture authProvider isVerified isOnline lastSeen language isBanned banReason bannedAt adminNotes chatMutedUntil chatMuteReason chatWarnings createdAt updatedAt";

// GET /admin/users?q=&role=all|donor|seeker&status=all|active|banned|online|unverified&page=&limit=&sort=
exports.listUsers = async (req, res) => {
  try {
    const { q, role = "all", status = "all", sort = "newest" } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

    const filter = {};
    const search = buildUserSearch(q);
    if (search) filter.$or = search;
    if (status === "banned") filter.isBanned = true;
    else if (status === "active") filter.isBanned = { $ne: true };
    else if (status === "online") filter.isOnline = true;
    else if (status === "unverified") filter.isVerified = false;

    const sortMap = { newest: { createdAt: -1 }, oldest: { createdAt: 1 }, active: { lastSeen: -1 }, name: { name: 1 } };
    const sortBy = sortMap[sort] || sortMap.newest;

    let users, total;
    if (role === "donor" || role === "seeker") {
      // Donor/seeker is decided by "has a donor profile". This used to load EVERY donor's userId into Node
      // (Donor.distinct) and send it back as a huge $in / $nin list — slow, and it breaks outright past MongoDB's
      // 16 MB result limit. The join now happens inside the database, using the indexed donors.userId.
      const projection = Object.fromEntries(SAFE_FIELDS.split(/\s+/).filter(Boolean).map((f) => [f, 1]));
      try {
        const [out] = await User.aggregate([
          { $match: filter },
          // localField + pipeline in one $lookup needs MongoDB 5.0+; on older servers this throws and we fall back below.
          { $lookup: { from: Donor.collection.name, localField: "_id", foreignField: "userId", pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }], as: "_donorProbe" } },
          { $match: { _donorProbe: role === "donor" ? { $ne: [] } : { $size: 0 } } },
          { $facet: {
            rows: [{ $sort: { ...sortBy, _id: -1 } }, { $skip: (page - 1) * limit }, { $limit: limit }, { $project: projection }],
            total: [{ $count: "n" }],
          } },
        ]).allowDiskUse(true);
        users = out.rows;
        total = out.total[0] ? out.total[0].n : 0;
      } catch (aggErr) {
        // Safety net: never let the Users screen break because of the optimisation. Slower, but identical results.
        console.warn("[admin/users] role filter via $lookup failed, using the legacy path:", aggErr && aggErr.message);
        const donorUserIds = await Donor.distinct("userId");
        const legacy = { ...filter, _id: role === "donor" ? { $in: donorUserIds } : { $nin: donorUserIds } };
        [users, total] = await Promise.all([
          User.find(legacy).select(SAFE_FIELDS).sort(sortBy).skip((page - 1) * limit).limit(limit).lean(),
          User.countDocuments(legacy),
        ]);
      }
    } else {
      [users, total] = await Promise.all([
        User.find(filter).select(SAFE_FIELDS).sort(sortBy).skip((page - 1) * limit).limit(limit).lean(),
        // Unfiltered totals come from collection metadata (instant) instead of counting every user.
        Object.keys(filter).length === 0 ? User.estimatedDocumentCount() : User.countDocuments(filter),
      ]);
    }

    const donors = await Donor.find({ userId: { $in: users.map((u) => u._id) } })
      .select("userId bloodType district isAvailable isSuspended isFlagged livesSaved").lean();
    const donorByUser = new Map(donors.map((d) => [String(d.userId), d]));

    res.status(200).json({
      success: true,
      users: users.map((u) => {
        const d = donorByUser.get(String(u._id));
        return { ...u, role: d ? "donor" : "seeker", donor: d || null };
      }),
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit) || 1, total },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/users/summary — headline numbers for the Users screen.
exports.getSummary = async (req, res) => {
  try {
    const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
    const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    // Identical for every admin: compute once per few seconds (single-flight) rather than 7 queries per request.
    const summary = await cached("admin:users-summary", Number(process.env.ADMIN_SUMMARY_CACHE_MS) || 15000, async () => {
      const [total, donors, banned, online, newToday, newWeek, unverified] = await Promise.all([
        User.estimatedDocumentCount(),
        Donor.estimatedDocumentCount(),
        User.countDocuments({ isBanned: true }),
        User.countDocuments({ isOnline: true }),
        User.countDocuments({ createdAt: { $gte: dayAgo } }),
        User.countDocuments({ createdAt: { $gte: weekAgo } }),
        User.countDocuments({ isVerified: false }),
      ]);
      return { total, donors, seekers: Math.max(0, total - donors), banned, online, newToday, newWeek, unverified };
    });
    res.status(200).json({ success: true, summary });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/users/:id — everything staff need to help or moderate one account.
exports.getUser = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid user id." });
    const user = await User.findById(id).select(SAFE_FIELDS).lean();
    if (!user) return res.status(404).json({ success: false, message: "User not found." });

    const [donor, sessions, seekerRequests, notifCount, unreadNotifs, support] = await Promise.all([
      Donor.findOne({ userId: id }).select("fullName bloodType gender age district province mobileNumber isAvailable isSuspended isFlagged livesSaved rating totalRatings lastDonationDate donorCode createdAt").lean(),
      Session.find({ userId: id, revokedAt: null, expiresAt: { $gt: new Date() } }).select("userAgent ip lastUsedAt createdAt").sort({ lastUsedAt: -1 }).limit(10).lean(),
      DonationRequest.aggregate([{ $match: { ...CARDS, seekerId: new mongoose.Types.ObjectId(id) } }, { $group: { _id: STATUS_KEY, n: { $sum: 1 } } }]),
      Notification.countDocuments({ userId: id }),
      Notification.countDocuments({ userId: id, isRead: false }),
      SupportConversation.findOne({ userId: id }).select("status lastMessageAt unreadByAdmin priority").lean(),
    ]);

    const requestsByStatus = {};
    seekerRequests.forEach((r) => { requestsByStatus[r._id] = r.n; });
    const requestsTotal = seekerRequests.reduce((a, r) => a + r.n, 0);

    let donorActivity = null;
    if (donor) {
      const received = await DonationRequest.aggregate([{ $match: { ...CARDS, donorId: donor._id } }, { $group: { _id: STATUS_KEY, n: { $sum: 1 } } }]);
      donorActivity = {};
      received.forEach((r) => { donorActivity[r._id] = r.n; });
    }

    res.status(200).json({
      success: true,
      user: { ...user, role: donor ? "donor" : "seeker" },
      donor: donor || null,
      sessions: sessions.map((s) => ({ ...s, device: String(s.userAgent || "").slice(0, 120) })),
      activity: { requestsTotal, requestsByStatus, donorActivity, notifications: notifCount, unreadNotifications: unreadNotifs },
      support: support || null,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/users/:id/ban  { reason }
exports.banUser = async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body.reason || "").trim().slice(0, 300);
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid user id." });
    if (!reason) return res.status(400).json({ success: false, message: "Add a reason — it's kept in the audit log." });
    const user = await User.findByIdAndUpdate(id, { $set: { isBanned: true, banReason: reason, bannedAt: new Date(), isOnline: false } }, { new: true }).select("name");
    if (!user) return res.status(404).json({ success: false, message: "User not found." });

    // Sign them out everywhere and hide any donor profile from search at once.
    await revokeAllForUser(id, "admin_ban");
    await Donor.updateOne({ userId: id }, { $set: { isSuspended: true, appearsInPublicSearch: false } });
    emitToUser(id, "account_suspended", { reason });
    // A banned person stops acting for any organization; one they owned is suspended.
    await require("../../services/organizations/members").handleMemberLost(id, "banned").catch((e) => console.error("org member removal failed:", e.message));

    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Banned user ${user.name}: ${reason}`, category: "users" });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/users/:id/unban
exports.unbanUser = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid user id." });
    const user = await User.findByIdAndUpdate(id, { $set: { isBanned: false, banReason: "", bannedAt: null } }, { new: true }).select("name");
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    // The donor profile (if any) stays suspended until staff reinstate it from the Donors screen,
    // so un-banning an account never silently re-lists a donor in public search.
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Lifted ban on user ${user.name}`, category: "users" });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/users/:id/force-logout
exports.forceLogout = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid user id." });
    const user = await User.findById(id).select("name");
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    await revokeAllForUser(id, "admin_force_logout");
    emitToUser(id, "force_logout", {});
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Signed ${user.name} out of all devices`, category: "users" });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/users/:id/notify  { title, message }
exports.notifyUser = async (req, res) => {
  try {
    const { id } = req.params;
    const title = String(req.body.title || "").trim().slice(0, 80);
    const message = String(req.body.message || "").trim().slice(0, 500);
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid user id." });
    if (!title || !message) return res.status(400).json({ success: false, message: "Title and message are required." });
    const user = await User.findById(id).select("name");
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    await createNotification({ userId: id, title, message, link: "/(tabs)/home" });
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Sent a notification to ${user.name}: "${title}"`, category: "users" });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// PATCH /admin/users/:id/notes  { notes } — private staff notes.
exports.saveNotes = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid user id." });
    const notes = String(req.body.notes || "").slice(0, 2000);
    const user = await User.findByIdAndUpdate(id, { $set: { adminNotes: notes } }, { new: true }).select("adminNotes");
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    res.status(200).json({ success: true, adminNotes: user.adminNotes });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports._internals = { buildUserSearch };
