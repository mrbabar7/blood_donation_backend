const mongoose = require("mongoose");
const { SupportMessage, SupportConversation, CannedReply } = require("../../models/supportMessageModel");
const User = require("../../models/userMode");
const Admin = require("../../models/adminModel");
const { Donor } = require("../../models/formModel");
const { writeAuditLog } = require("./auditLogController");
const { sendToUser } = require("../../email-sender/mailer");
const { createNotification } = require("../notificationController");
const { emitToUser, emitToAdmins } = require("../../services/socketService");

const isId = (v) => mongoose.isValidObjectId(v);
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const USER_FIELDS = "name email phone isOnline lastSeen profilePicture isBanned";

// Whether each user also has a donor profile (everyone else is a seeker).
async function roleMap(userIds) {
  const donors = await Donor.find({ userId: { $in: userIds } }).select("userId bloodType district").lean();
  const map = new Map();
  donors.forEach((d) => map.set(String(d.userId), d));
  return map;
}

// GET /admin/support/conversations?status=&q=&assigned=&priority=&unread=
exports.listConversations = async (req, res) => {
  try {
    const { status, q, assigned, priority, unread } = req.query;
    const filter = {};
    if (status && status !== "all") filter.status = status;
    if (priority && priority !== "all") filter.priority = priority;
    if (assigned === "me") filter.assignedTo = req.admin._id;
    else if (assigned === "unassigned") filter.assignedTo = null;
    else if (assigned && isId(assigned)) filter.assignedTo = assigned;
    if (unread === "true") filter.unreadByAdmin = { $gt: 0 };

    if (q && String(q).trim()) {
      const rx = new RegExp(escapeRegex(String(q).trim()), "i");
      const users = await User.find({ $or: [{ name: rx }, { email: rx }, { phone: rx }] }).select("_id").limit(200);
      filter.$or = [{ userId: { $in: users.map((u) => u._id) } }, { subject: rx }, { lastMessagePreview: rx }];
    }

    // The queue counts don't depend on the list query, so they run alongside it (they used to run after it, one
    // after another). The global ones are shared by every agent for a few seconds; only "mine" is per-agent.
    const countsPromise = Promise.all([
      cachedStat("admin:support-counts", Number(process.env.ADMIN_SUPPORT_COUNTS_CACHE_MS) || 3000, async () => {
        const [open, resolved, unreadCount, unassigned, urgent] = await Promise.all([
          SupportConversation.countDocuments({ status: "open" }),
          SupportConversation.countDocuments({ status: "resolved" }),
          SupportConversation.countDocuments({ unreadByAdmin: { $gt: 0 } }),
          SupportConversation.countDocuments({ status: "open", assignedTo: null }),
          SupportConversation.countDocuments({ status: "open", priority: { $in: ["high", "urgent"] } }),
        ]);
        return { open, resolved, unread: unreadCount, unassigned, urgent };
      }),
      SupportConversation.countDocuments({ status: "open", assignedTo: req.admin._id }),
    ]);
    countsPromise.catch(() => {}); // if the list query below throws first, this must not become an unhandled rejection

    const convs = await SupportConversation.find(filter)
      .populate("userId", USER_FIELDS)
      .sort({ unreadByAdmin: -1, lastMessageAt: -1 })
      .limit(200)
      .lean();
    // A user deleted since writing in leaves an orphan conversation: skip it.
    const live = convs.filter((c) => c.userId && c.userId._id);
    const roles = await roleMap(live.map((c) => c.userId._id));
    // Conversations created before the live-support upgrade lack the newer fields: fill the defaults.
    const conversations = live.map((c) => ({
      ...c,
      priority: c.priority || "normal",
      tags: c.tags || [],
      unreadByAdmin: c.unreadByAdmin || 0,
      userRole: roles.has(String(c.userId._id)) ? "donor" : "seeker",
      bloodType: roles.get(String(c.userId._id))?.bloodType || null,
    }));

    const [globalCounts, mine] = await countsPromise;

    res.status(200).json({
      success: true,
      conversations,
      counts: { ...globalCounts, mine },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/support/conversations/:userId — thread + who the user is. Opening a
// thread marks the user's messages as read by staff.
exports.getThread = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!isId(userId)) return res.status(400).json({ success: false, message: "Invalid user id." });

    const [messages, conversation, user, donor] = await Promise.all([
      SupportMessage.find({ userId }).sort({ createdAt: 1 }).lean(),
      SupportConversation.findOne({ userId }).lean(),
      User.findById(userId).select(USER_FIELDS + " createdAt language").lean(),
      Donor.findOne({ userId }).select("fullName bloodType district province isAvailable isSuspended livesSaved rating donorCode").lean(),
    ]);

    if (conversation && conversation.unreadByAdmin > 0) {
      await SupportConversation.updateOne({ userId }, { $set: { unreadByAdmin: 0 } });
      const readAt = new Date();
      await SupportMessage.updateMany({ userId, senderType: "user", readAt: null }, { $set: { readAt } });
      emitToUser(userId, "support_read", { at: readAt });
      emitToAdmins("support:read", { userId: String(userId) });
    }

    res.status(200).json({
      success: true,
      messages,
      conversation: conversation ? { ...conversation, unreadByAdmin: 0, priority: conversation.priority || "normal", tags: conversation.tags || [] } : null,
      user: user ? { ...user, role: donor ? "donor" : "seeker" } : null,
      donor: donor || null,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/support/conversations/:userId/reply  { text }
exports.reply = async (req, res) => {
  try {
    const { userId } = req.params;
    const text = typeof req.body.text === "string" ? req.body.text.trim() : "";
    if (!isId(userId)) return res.status(400).json({ success: false, message: "Invalid user id." });
    if (!text) return res.status(400).json({ success: false, message: "Message required." });
    if (text.length > 4000) return res.status(400).json({ success: false, message: "Message is too long." });

    const message = await SupportMessage.create({
      userId, senderType: "admin", senderName: req.admin.name, adminId: req.admin._id, text,
    });

    const now = new Date();
    const prior = await SupportConversation.findOne({ userId }).select("firstResponseAt assignedTo");
    const set = {
      lastMessageAt: now,
      lastMessagePreview: text.slice(0, 140),
      lastSenderType: "admin",
      status: "open",
      resolvedAt: null,
      waitingSince: null,
      unreadByAdmin: 0,
    };
    if (!prior || !prior.firstResponseAt) set.firstResponseAt = now;
    // Whoever answers first on an unassigned chat picks it up.
    if (!prior || !prior.assignedTo) { set.assignedTo = req.admin._id; set.assignedName = req.admin.name; }
    const conversation = await SupportConversation.findOneAndUpdate({ userId }, { $set: set }, { upsert: true, new: true });

    // Real-time delivery to the user's open app + sync other agents' screens.
    emitToUser(userId, "support_message", { _id: message._id, senderType: "admin", senderName: req.admin.name, text, createdAt: message.createdAt });
    emitToAdmins("support:new_message", { userId: String(userId), message, conversation, fromAdminId: String(req.admin._id) });

    sendToUser(userId, "supportReply", { agent: req.admin.name, text });
    createNotification({
      userId,
      title: "New reply from support",
      message: text.slice(0, 140),
      link: "/help-center?chat=1",
      emailCopy: false,
    });
    res.status(201).json({ success: true, message, conversation });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/support/conversations/:userId/note  { text } — staff-only.
exports.addNote = async (req, res) => {
  try {
    const { userId } = req.params;
    const text = typeof req.body.text === "string" ? req.body.text.trim() : "";
    if (!isId(userId)) return res.status(400).json({ success: false, message: "Invalid user id." });
    if (!text) return res.status(400).json({ success: false, message: "Note required." });
    const note = await SupportMessage.create({
      userId, senderType: "admin", senderName: req.admin.name, adminId: req.admin._id, text, isInternalNote: true,
    });
    emitToAdmins("support:note", { userId: String(userId), message: note });
    res.status(201).json({ success: true, message: note });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// PATCH /admin/support/conversations/:userId  { priority?, tags?, assignedTo?, subject? }
exports.updateConversation = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!isId(userId)) return res.status(400).json({ success: false, message: "Invalid user id." });
    const set = {};
    const { priority, tags, assignedTo, subject } = req.body;
    if (priority !== undefined) {
      if (!["low", "normal", "high", "urgent"].includes(priority)) return res.status(400).json({ success: false, message: "Invalid priority." });
      set.priority = priority;
    }
    if (tags !== undefined) {
      if (!Array.isArray(tags)) return res.status(400).json({ success: false, message: "Tags must be a list." });
      set.tags = [...new Set(tags.map((t) => String(t).trim().toLowerCase().slice(0, 24)).filter(Boolean))].slice(0, 8);
    }
    if (subject !== undefined) set.subject = String(subject).slice(0, 120);
    if (assignedTo !== undefined) {
      if (assignedTo === null || assignedTo === "") {
        set.assignedTo = null; set.assignedName = "";
      } else {
        if (!isId(assignedTo)) return res.status(400).json({ success: false, message: "Invalid assignee." });
        const agent = await Admin.findById(assignedTo).select("name status");
        if (!agent || agent.status !== "active") return res.status(400).json({ success: false, message: "That team member isn't active." });
        set.assignedTo = agent._id; set.assignedName = agent.name;
      }
    }
    const conversation = await SupportConversation.findOneAndUpdate({ userId }, { $set: set }, { new: true });
    if (!conversation) return res.status(404).json({ success: false, message: "Conversation not found." });
    emitToAdmins("support:conversation_updated", { userId: String(userId), conversation });
    res.status(200).json({ success: true, conversation });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.markResolved = async (req, res) => {
  try {
    const { userId } = req.params;
    const conversation = await SupportConversation.findOneAndUpdate(
      { userId },
      { $set: { status: "resolved", resolvedAt: new Date(), resolvedBy: req.admin.name, waitingSince: null, unreadByAdmin: 0 } },
      { new: true }
    );
    emitToUser(userId, "support_resolved", {});
    emitToAdmins("support:conversation_updated", { userId: String(userId), conversation });
    createNotification({
      userId,
      title: "Support conversation resolved",
      message: "We've marked your support conversation as resolved. Message us again anytime if you still need help.",
      link: "/help-center?chat=1",
      emailCopy: false,
    });
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Marked support conversation resolved`, category: "platform" });
    res.status(200).json({ success: true, conversation });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.reopen = async (req, res) => {
  try {
    const { userId } = req.params;
    const conversation = await SupportConversation.findOneAndUpdate(
      { userId },
      { $set: { status: "open", resolvedAt: null, resolvedBy: "" } },
      { new: true }
    );
    if (!conversation) return res.status(404).json({ success: false, message: "Conversation not found." });
    emitToAdmins("support:conversation_updated", { userId: String(userId), conversation });
    res.status(200).json({ success: true, conversation });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/support/start  { userId, text, subject? } — staff reaches out first.
exports.startConversation = async (req, res) => {
  try {
    const { userId, subject } = req.body;
    const text = typeof req.body.text === "string" ? req.body.text.trim() : "";
    if (!isId(userId)) return res.status(400).json({ success: false, message: "Choose a user first." });
    if (!text) return res.status(400).json({ success: false, message: "Message required." });
    const user = await User.findById(userId).select("name");
    if (!user) return res.status(404).json({ success: false, message: "User not found." });

    const now = new Date();
    const message = await SupportMessage.create({ userId, senderType: "admin", senderName: req.admin.name, adminId: req.admin._id, text });
    const conversation = await SupportConversation.findOneAndUpdate(
      { userId },
      {
        $set: {
          status: "open", lastMessageAt: now, lastMessagePreview: text.slice(0, 140), lastSenderType: "admin",
          waitingSince: null, resolvedAt: null, firstResponseAt: now,
          assignedTo: req.admin._id, assignedName: req.admin.name,
          ...(subject ? { subject: String(subject).slice(0, 120) } : {}),
        },
        $setOnInsert: { userId },
      },
      { upsert: true, new: true }
    );
    emitToUser(userId, "support_message", { _id: message._id, senderType: "admin", senderName: req.admin.name, text, createdAt: message.createdAt });
    emitToAdmins("support:new_message", { userId: String(userId), message, conversation, fromAdminId: String(req.admin._id) });
    createNotification({ userId, title: "Message from support", message: text.slice(0, 140), link: "/help-center?chat=1", emailCopy: false });
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Started a support conversation with ${user.name}`, category: "platform" });
    res.status(201).json({ success: true, message, conversation });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/support/stats — real numbers from the conversation timestamps. Identical for every agent, so it is
// computed once per few seconds (single-flight) and cleared the moment a support message/conversation changes
// (services/adminRealtime.js), instead of once per agent per refresh.
const { cached: cachedStat } = require("../../utils/ttlCache");
exports.getStats = async (req, res) => {
  try {
    const stats = await cachedStat("admin:support-stats", Number(process.env.ADMIN_SUPPORT_STATS_CACHE_MS) || 5000, computeSupportStats);
    res.status(200).json({ success: true, stats });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

async function computeSupportStats() {
  {
    const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
    const waitingCutoff = new Date(Date.now() - 15 * 60 * 1000);

    const [open, unassigned, unread, waitingLong, resolvedToday, responseAgg] = await Promise.all([
      SupportConversation.countDocuments({ status: "open" }),
      SupportConversation.countDocuments({ status: "open", assignedTo: null }),
      SupportConversation.countDocuments({ unreadByAdmin: { $gt: 0 } }),
      SupportConversation.countDocuments({ status: "open", waitingSince: { $ne: null, $lte: waitingCutoff } }),
      SupportConversation.countDocuments({ status: "resolved", resolvedAt: { $gte: startOfDay } }),
      // Average first-response time, grouped in the database (was: load every conversation of the last 30 days
      // into Node and average them there). Negative gaps (clock skew) are ignored, as before.
      SupportConversation.aggregate([
        { $match: { firstResponseAt: { $ne: null }, createdAt: { $gte: since }, $expr: { $gte: [{ $subtract: ["$firstResponseAt", "$createdAt"] }, 0] } } },
        { $group: { _id: null, avgMs: { $avg: { $subtract: ["$firstResponseAt", "$createdAt"] } } } },
      ]),
    ]);
    const avgFirstResponseSeconds = responseAgg[0] && Number.isFinite(responseAgg[0].avgMs) ? Math.round(responseAgg[0].avgMs / 1000) : null;

    return { open, unassigned, unread, waitingLong, resolvedToday, avgFirstResponseSeconds };
  }
}

// ---- Canned replies ---------------------------------------------------------
exports.listCanned = async (req, res) => {
  try {
    const replies = await CannedReply.find().sort({ category: 1, title: 1 });
    res.status(200).json({ success: true, replies });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.createCanned = async (req, res) => {
  try {
    const { title, text, category } = req.body;
    if (!title || !text) return res.status(400).json({ success: false, message: "Title and text are required." });
    const reply = await CannedReply.create({ title, text, category: category || "general", createdBy: req.admin.name });
    res.status(201).json({ success: true, reply });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateCanned = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const { title, text, category } = req.body;
    const reply = await CannedReply.findByIdAndUpdate(req.params.id, { $set: { ...(title && { title }), ...(text && { text }), ...(category && { category }) } }, { new: true, runValidators: true });
    if (!reply) return res.status(404).json({ success: false, message: "Reply not found." });
    res.status(200).json({ success: true, reply });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteCanned = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    await CannedReply.findByIdAndDelete(req.params.id);
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/support/agents — active staff the chat can be assigned to.
exports.listAgents = async (req, res) => {
  try {
    const agents = await Admin.find({ status: "active" }).select("name email role").sort({ name: 1 });
    res.status(200).json({ success: true, agents });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
