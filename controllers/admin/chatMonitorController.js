const mongoose = require("mongoose");
const Message = require("../../models/messageModel");
const User = require("../../models/userMode");
const { DonationRequest, Donor } = require("../../models/formModel");
const { ChatFlag, ChatRule } = require("../../models/chatModerationModels");
const { clearRulesCache } = require("../../services/chatModerationService");
const { createNotification } = require("../notificationController");
const { revokeAllForUser } = require("../../utils/sessionService");
const { emitToUser } = require("../../services/socketService");
const { writeAuditLog } = require("./auditLogController");
const { DELETED_NAME } = require("../../utils/deletedAccount");

// Someone whose account was deleted still has a place in the conversation
const deletedUser = (id) => ({ _id: id, name: DELETED_NAME, deleted: true });

const { statusNameOf } = require("../../services/requestLifecycle/queries");
const requestSummary = (r) => ({ requestStatus: r ? statusNameOf(r) : null, bloodType: r ? r.requestedBloodType : null });
const isId = (v) => mongoose.isValidObjectId(v);
const oid = (v) => new mongoose.Types.ObjectId(String(v));
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const REASONS = ["phone_number", "external_link", "social_contact", "money_request", "abusive_language", "personal_chat", "custom_keyword"];

// GET /admin/chats?q=&flagged=true&page=&limit=  — one row per conversation (per blood request).
exports.listConversations = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const match = {};

    if (req.query.q && String(req.query.q).trim()) {
      const rx = new RegExp(escapeRegex(String(req.query.q).trim()), "i");
      const users = await User.find({ $or: [{ name: rx }, { email: rx }, { phone: rx }] }).select("_id").limit(200).lean();
      const ids = users.map((u) => u._id);
      match.$or = [{ senderId: { $in: ids } }, { receiverId: { $in: ids } }];
    }
    if (req.query.user && isId(req.query.user)) {
      match.$or = [{ senderId: oid(req.query.user) }, { receiverId: oid(req.query.user) }];
    }
    if (req.query.flagged === "true") {
      const reqIds = await ChatFlag.distinct("requestId", { status: "open" });
      match.requestId = { $in: reqIds };
    }

    const groupStages = [
      { $match: match },
      { $sort: { createdAt: -1 } },
      { $group: { _id: "$requestId", lastAt: { $first: "$createdAt" }, count: { $sum: 1 }, a: { $first: "$senderId" }, b: { $first: "$receiverId" } } },
    ];
    const [rows, totalAgg] = await Promise.all([
      Message.aggregate([...groupStages, { $sort: { lastAt: -1 } }, { $skip: (page - 1) * limit }, { $limit: limit }]),
      Message.aggregate([...groupStages, { $count: "n" }]),
    ]);

    const userIds = [...new Set(rows.flatMap((r) => [String(r.a), String(r.b)]))];
    const reqIds = rows.map((r) => r._id);
    const [users, flagCounts, requests] = await Promise.all([
      User.find({ _id: { $in: userIds } }).select("name profilePicture isBanned chatMutedUntil").lean(),
      ChatFlag.aggregate([{ $match: { requestId: { $in: reqIds }, status: "open" } }, { $group: { _id: "$requestId", n: { $sum: 1 } } }]),
      DonationRequest.find({ _id: { $in: reqIds } }).select("lc requestedBloodType").lean(),
    ]);
    const uMap = new Map(users.map((u) => [String(u._id), u]));
    const fMap = new Map(flagCounts.map((f) => [String(f._id), f.n]));
    const rMap = new Map(requests.map((r) => [String(r._id), r]));

    res.status(200).json({
      success: true,
      conversations: rows.map((r) => ({
        requestId: r._id, lastAt: r.lastAt, messageCount: r.count,
        participants: [r.a, r.b].map((id) => uMap.get(String(id)) || deletedUser(id)),
        openFlags: fMap.get(String(r._id)) || 0,
        ...requestSummary(rMap.get(String(r._id))),
      })),
      pagination: { currentPage: page, totalPages: Math.ceil((totalAgg[0]?.n || 0) / limit) || 1, total: totalAgg[0]?.n || 0 },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/chats/:requestId — the full thread. Opening it is written to the audit log.
exports.getConversation = async (req, res) => {
  try {
    const { requestId } = req.params;
    if (!isId(requestId)) return res.status(400).json({ success: false, message: "Invalid id." });
    // Private chats are opened for a review only: an open report or flag, or a written
    // reason, which goes to the audit log.
    const reason = String(req.query.reason || "").trim().slice(0, 200);
    const underReview = await ChatFlag.exists({ requestId, status: "open" });
    if (!underReview && reason.length < 5) {
      return res.status(403).json({ success: false, code: "REASON_REQUIRED", message: "Nothing in this chat is flagged or reported. Write why you need to open it." });
    }
    const messages = await Message.find({ requestId }).sort({ createdAt: 1 }).limit(1000).select("-__v").lean();
    if (messages.length === 0) return res.status(404).json({ success: false, message: "No messages in this conversation." });

    const ids = [...new Set(messages.flatMap((m) => [String(m.senderId), String(m.receiverId)]))];
    const [users, flags, request, donors] = await Promise.all([
      User.find({ _id: { $in: ids } }).select("name email phone profilePicture isBanned isOnline chatMutedUntil chatMuteReason chatWarnings").lean(),
      ChatFlag.find({ requestId }).sort({ createdAt: -1 }).lean(),
      DonationRequest.findById(requestId).select("lc requestedBloodType seekerId seekerName createdAt").lean(),
      Donor.find({ userId: { $in: ids } }).select("userId bloodType").lean(),
    ]);
    const donorSet = new Set(donors.map((d) => String(d.userId)));
    await writeAuditLog({
      actorId: req.admin._id, actorName: req.admin.name, category: "chats",
      action: `Viewed chat between ${users.map((u) => u.name).join(" and ")} (${reason ? `reason: ${reason}` : "open flag or report"})`,
    });
    res.status(200).json({
      success: true,
      messages,
      users: [
        ...users.map((u) => ({ ...u, role: donorSet.has(String(u._id)) ? "donor" : "seeker" })),
        ...ids.filter((id) => !users.some((u) => String(u._id) === id)).map((id) => ({ ...deletedUser(id), role: request && String(request.seekerId) === id ? "seeker" : "donor" })),
      ],
      flags,
      request: request
        ? { _id: request._id, status: statusNameOf(request), bloodType: request.requestedBloodType, seekerName: request.seekerName, createdAt: request.createdAt }
        : null,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Both people see a tombstone from now on; the content stays in the database as evidence.
async function removeForEveryone(message) {
  message.deletedForEveryone = true;
  message.deletedAt = new Date();
  message.removedByStaff = true;
  if (message.location && message.location.isLive) message.location.isLive = false;
  await message.save();
  [message.senderId, message.receiverId].forEach((uid) => emitToUser(uid, "chat_message_deleted", { requestId: String(message.requestId), messageId: String(message._id), forEveryone: true }));
  await require("../../services/chat/hub").fromFirstApi("changed", { user: { _id: message.senderId }, requestId: message.requestId, message: message.toObject() }).catch(() => {});
}

// DELETE /admin/chats/messages/:id  { reason }  — removes content for both people (tombstone stays).
exports.deleteMessage = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const message = await Message.findById(req.params.id);
    if (!message) return res.status(404).json({ success: false, message: "Message not found." });
    const snapshot = message.text;
    await removeForEveryone(message);
    // The evidence stays attached to its flag (if any); mark them resolved.
    await ChatFlag.updateMany({ messageId: message._id, status: "open" }, { $set: { status: "actioned", resolution: "message removed", reviewedBy: req.admin.name, reviewedAt: new Date() } });
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, category: "chats", action: `Removed a chat message: "${String(snapshot).slice(0, 60)}"${req.body.reason ? ` — ${req.body.reason}` : ""}` });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/chat-flags?status=open|dismissed|actioned|all&severity=&reason=&page=
exports.listFlags = async (req, res) => {
  try {
    const { status = "open", severity, reason } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const filter = {};
    if (status !== "all") filter.status = status;
    if (severity && ["low", "medium", "high"].includes(severity)) filter.severity = severity;
    if (reason && REASONS.includes(reason)) filter.reasons = reason;

    const [flags, total, open] = await Promise.all([
      ChatFlag.find(filter).sort({ severity: -1, createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      ChatFlag.countDocuments(filter),
      ChatFlag.countDocuments({ status: "open" }),
    ]);
    const ids = [...new Set(flags.flatMap((f) => [String(f.senderId), String(f.receiverId)]))];
    const users = await User.find({ _id: { $in: ids } }).select("name profilePicture isBanned chatMutedUntil chatWarnings").lean();
    const uMap = new Map(users.map((u) => [String(u._id), u]));
    res.status(200).json({
      success: true,
      openCount: open,
      flags: flags.map((f) => ({ ...f, sender: uMap.get(String(f.senderId)) || null, receiver: uMap.get(String(f.receiverId)) || null })),
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit) || 1, total },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Shared actions on a user, used by flags and by the user menu.
async function muteUser(userId, hours, reason) {
  const until = new Date(Date.now() + hours * 3600 * 1000);
  await User.updateOne({ _id: userId }, { $set: { chatMutedUntil: until, chatMuteReason: reason || "Restricted by staff" } });
  await createNotification({ userId, title: "Chat temporarily restricted", message: `Your chat access is paused for ${hours >= 24 && hours % 24 === 0 ? `${hours / 24} day(s)` : `${hours} hour(s)`} because messages were sent outside the emergency purpose.`, link: "/help-center", emailCopy: false });
  emitToUser(userId, "chat_restricted", { until });
  return until;
}
async function warnUser(userId, message) {
  await User.updateOne({ _id: userId }, { $inc: { chatWarnings: 1 } });
  await createNotification({ userId, title: "Please keep chats to the emergency", message, link: "/(tabs)/home", emailCopy: false });
}
const DEFAULT_WARNING = "Please use chat only for coordinating the blood request. Personal conversations, sharing contact details or payment requests aren't allowed.";

// POST /admin/chat-flags/:id/resolve { action: dismiss|warn|mute|ban, hours?, note?, removeMessage? }
exports.resolveFlag = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const flag = await ChatFlag.findById(req.params.id);
    if (!flag) return res.status(404).json({ success: false, message: "Flag not found." });
    const { action, note } = req.body;
    const hours = Math.min(24 * 30, Math.max(1, parseInt(req.body.hours, 10) || 24));
    const sender = await User.findById(flag.senderId).select("name");
    let resolution;
    let status = "actioned";

    if (action === "dismiss") { resolution = "dismissed (no violation)"; status = "dismissed"; }
    else if (action === "warn") { await warnUser(flag.senderId, String(note || "").trim() || DEFAULT_WARNING); resolution = "warned"; }
    else if (action === "mute") { await muteUser(flag.senderId, hours, `Staff: ${String(note || "policy violation").slice(0, 120)}`); resolution = `chat muted ${hours}h`; }
    else if (action === "ban") {
      await User.updateOne({ _id: flag.senderId }, { $set: { isBanned: true, banReason: `Chat abuse: ${String(note || "repeated violations").slice(0, 200)}`, bannedAt: new Date(), isOnline: false } });
      await revokeAllForUser(flag.senderId, "admin_ban");
      emitToUser(flag.senderId, "account_suspended", { reason: "Chat abuse" });
      await require("../../services/organizations/members").handleMemberLost(flag.senderId, "banned").catch((e) => console.error("org member removal failed:", e.message));
      resolution = "account banned";
    } else return res.status(400).json({ success: false, message: "Unknown action." });

    if (req.body.removeMessage) {
      const m = await Message.findById(flag.messageId);
      if (m && !m.deletedForEveryone) {
        await removeForEveryone(m);
        resolution += " + message removed";
      }
    }
    flag.status = status; flag.resolution = resolution; flag.note = String(note || "").slice(0, 300);
    flag.reviewedBy = req.admin.name; flag.reviewedAt = new Date();
    await flag.save();
    // The same sender's other open flags on the same message are settled together.
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, category: "chats", action: `Reviewed a chat flag from ${sender?.name || "a user"}: ${resolution}` });
    res.status(200).json({ success: true, flag });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/chat-flags/bulk-dismiss { ids }
exports.bulkDismiss = async (req, res) => {
  try {
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).filter(isId).slice(0, 200);
    const r = await ChatFlag.updateMany({ _id: { $in: ids }, status: "open" }, { $set: { status: "dismissed", resolution: "dismissed (no violation)", reviewedBy: req.admin.name, reviewedAt: new Date() } });
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, category: "chats", action: `Dismissed ${r.modifiedCount ?? 0} chat flag(s)` });
    res.status(200).json({ success: true, affected: r.modifiedCount ?? 0 });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/chats/flag-message { messageId, note } — a moderator flags something the scanner missed.
exports.flagMessage = async (req, res) => {
  try {
    if (!isId(req.body.messageId)) return res.status(400).json({ success: false, message: "Invalid message." });
    const m = await Message.findById(req.body.messageId);
    if (!m) return res.status(404).json({ success: false, message: "Message not found." });
    const exists = await ChatFlag.findOne({ messageId: m._id, status: "open" });
    if (exists) return res.status(200).json({ success: true, flag: exists });
    const flag = await ChatFlag.create({ messageId: m._id, requestId: m.requestId, senderId: m.senderId, receiverId: m.receiverId, text: m.text, reasons: ["manual_review"], severity: "medium", source: "manual", note: String(req.body.note || "").slice(0, 300) });
    res.status(201).json({ success: true, flag });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/chats/users/:id/mute { hours, reason } | /unmute | /warn { message }
exports.muteChatUser = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const user = await User.findById(req.params.id).select("name");
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    const hours = Math.min(24 * 90, Math.max(1, parseInt(req.body.hours, 10) || 24));
    const until = await muteUser(user._id, hours, `Staff: ${String(req.body.reason || "policy violation").slice(0, 120)}`);
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, category: "chats", action: `Muted chat for ${user.name} for ${hours}h${req.body.reason ? ` — ${req.body.reason}` : ""}` });
    res.status(200).json({ success: true, until });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
exports.unmuteChatUser = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const user = await User.findByIdAndUpdate(req.params.id, { $set: { chatMutedUntil: null, chatMuteReason: "" } }, { new: true }).select("name");
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, category: "chats", action: `Restored chat access for ${user.name}` });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
exports.warnChatUser = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const user = await User.findById(req.params.id).select("name");
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    await warnUser(user._id, String(req.body.message || "").trim().slice(0, 400) || DEFAULT_WARNING);
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, category: "chats", action: `Warned ${user.name} about chat use` });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET/PUT /admin/chat-rules
exports.getRules = async (req, res) => {
  try {
    let rules = await ChatRule.findOne();
    if (!rules) rules = await ChatRule.create({});
    res.status(200).json({ success: true, rules });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
exports.updateRules = async (req, res) => {
  try {
    let rules = await ChatRule.findOne();
    if (!rules) rules = new ChatRule({});
    const b = req.body || {};
    ["enabled", "detectPhoneNumbers", "detectLinks", "detectSocialHandles", "detectProfanity", "detectPersonalChat", "detectMoneyRequests"].forEach((k) => { if (typeof b[k] === "boolean") rules[k] = b[k]; });
    if (Array.isArray(b.customKeywords)) rules.customKeywords = [...new Set(b.customKeywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean))].slice(0, 100);
    ["autoWarnAtFlags", "autoMuteAtFlags", "autoMuteHours"].forEach((k) => { if (b[k] !== undefined && !Number.isNaN(Number(b[k]))) rules[k] = Math.max(0, Math.round(Number(b[k]))); });
    if (rules.autoMuteHours < 1) rules.autoMuteHours = 1;
    if (typeof b.warningMessage === "string" && b.warningMessage.trim()) rules.warningMessage = b.warningMessage.trim().slice(0, 400);
    await rules.save();
    clearRulesCache();
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, category: "chats", action: "Updated automatic chat rules" });
    res.status(200).json({ success: true, rules });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/chat-stats
exports.getStats = async (req, res) => {
  try {
    const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
    const week = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    const [messagesToday, flagsToday, openFlags, mutedNow, top, byReason] = await Promise.all([
      Message.countDocuments({ createdAt: { $gte: startOfDay } }),
      ChatFlag.countDocuments({ createdAt: { $gte: startOfDay } }),
      ChatFlag.countDocuments({ status: "open" }),
      User.countDocuments({ chatMutedUntil: { $gt: new Date() } }),
      ChatFlag.aggregate([{ $match: { createdAt: { $gte: week }, status: { $ne: "dismissed" } } }, { $group: { _id: "$senderId", n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 5 }]),
      ChatFlag.aggregate([{ $match: { createdAt: { $gte: week } } }, { $unwind: "$reasons" }, { $group: { _id: "$reasons", n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
    ]);
    const users = await User.find({ _id: { $in: top.map((t) => t._id) } }).select("name chatMutedUntil").lean();
    const uMap = new Map(users.map((u) => [String(u._id), u]));
    res.status(200).json({
      success: true,
      stats: {
        messagesToday, flagsToday, openFlags, mutedNow,
        topFlagged: top.map((t) => ({ userId: t._id, name: uMap.get(String(t._id))?.name || "Unknown", flags: t.n, muted: !!(uMap.get(String(t._id))?.chatMutedUntil && uMap.get(String(t._id)).chatMutedUntil > new Date()) })),
        byReason: byReason.map((r) => ({ reason: r._id, count: r.n })),
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
