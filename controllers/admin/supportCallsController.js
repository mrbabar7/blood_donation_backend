const mongoose = require("mongoose");
const SupportCall = require("../../models/supportCallModel");
const User = require("../../models/userMode");
const { buildIceConfig } = require("../../services/iceConfigService");
const { agentsOnline } = require("../../services/supportAvailability");
const { createNotification } = require("../notificationController");
const { writeAuditLog } = require("./auditLogController");

const isId = (v) => mongoose.isValidObjectId(v);
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PUBLIC = "-userSocketId -agentSocketId -__v";

// GET /admin/support-calls?status=&q=&mine=true&page=&limit=
exports.listCalls = async (req, res) => {
  try {
    const { status = "all", q, mine } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const filter = {};
    if (status !== "all" && ["ringing", "active", "completed", "missed", "cancelled"].includes(status)) filter.status = status;
    if (mine === "true") filter.agentId = req.admin._id;
    if (q && String(q).trim()) filter.userName = new RegExp(escapeRegex(String(q).trim()), "i");
    // A single caller's history (used by the call drawer / caller card).
    if (req.query.userId && isId(req.query.userId)) filter.userId = req.query.userId;
    // Missed calls nobody has dealt with yet = the callback queue.
    if (req.query.needsAction === "true") { filter.status = "missed"; filter.disposition = ""; }

    const [calls, total] = await Promise.all([
      SupportCall.find(filter).select(PUBLIC).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      SupportCall.countDocuments(filter),
    ]);
    const users = await User.find({ _id: { $in: calls.map((c) => c.userId) } }).select("phone email profilePicture isOnline").lean();
    const uMap = new Map(users.map((u) => [String(u._id), u]));
    res.status(200).json({
      success: true,
      calls: calls.map((c) => ({ ...c, user: uMap.get(String(c.userId)) || null })),
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit) || 1, total },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Stats are identical for every agent (apart from the timezone the hours are bucketed in), so they are computed
// once per few seconds per timezone (single-flight) instead of once per agent per refresh. Any change to a call
// clears them straight away (services/adminRealtime.js -> bustCallStats), so counters never lag an action.
const { cached } = require("../../utils/ttlCache");
const CALL_STATS_TTL_MS = Number(process.env.ADMIN_CALL_STATS_CACHE_MS) || 5000;
const callStatKeys = new Set();
exports.bustCallStats = () => { const { invalidate } = require("../../utils/ttlCache"); callStatKeys.forEach((k) => invalidate(k)); };

// GET /admin/support-calls/stats
exports.getStats = async (req, res) => {
  try {
    // Buckets "today" by hour in the viewer's timezone (?tz=Asia/Karachi). Falls back to the server's.
    let tz = String(req.query.tz || "");
    try { new Intl.DateTimeFormat("en", { timeZone: tz }); } catch (_) { tz = ""; }
    const key = `admin:callstats:${tz}`;
    callStatKeys.add(key);
    if (callStatKeys.size > 60) callStatKeys.clear(); // bounded: tz strings come from clients
    res.status(200).json(await cached(key, CALL_STATS_TTL_MS, () => computeCallStats(tz)));
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

async function computeCallStats(tz) {
  {
    const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
    const tzOpt = tz ? { timezone: tz } : {};
    const [today, answeredToday, missedToday, missedOpen, agg, online, live, hourlyRaw, agentsRaw, dispRaw, oldestMissed] = await Promise.all([
      SupportCall.countDocuments({ createdAt: { $gte: startOfDay } }),
      SupportCall.countDocuments({ createdAt: { $gte: startOfDay }, answeredAt: { $ne: null } }),
      SupportCall.countDocuments({ createdAt: { $gte: startOfDay }, status: "missed" }),
      SupportCall.countDocuments({ status: "missed", disposition: "" }),
      SupportCall.aggregate([{ $match: { createdAt: { $gte: new Date(Date.now() - 30 * 24 * 3600 * 1000) }, answeredAt: { $ne: null } } }, { $group: { _id: null, avgWait: { $avg: "$waitSeconds" }, avgDuration: { $avg: "$durationSeconds" }, n: { $sum: 1 } } }]),
      agentsOnline(),
      SupportCall.countDocuments({ status: { $in: ["ringing", "active"] } }),
      SupportCall.aggregate([
        { $match: { createdAt: { $gte: new Date(Date.now() - 36 * 3600 * 1000) } } },
        { $project: { status: 1, h: { $hour: { date: "$createdAt", ...tzOpt } }, d: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", ...tzOpt } } } },
        { $group: { _id: { h: "$h", d: "$d", missed: { $eq: ["$status", "missed"] } }, n: { $sum: 1 } } },
      ]),
      SupportCall.aggregate([
        { $match: { createdAt: { $gte: startOfDay }, answeredAt: { $ne: null }, agentName: { $ne: "" } } },
        { $group: { _id: "$agentName", calls: { $sum: 1 }, talkSeconds: { $sum: "$durationSeconds" }, avgWait: { $avg: "$waitSeconds" } } },
        { $sort: { calls: -1 } }, { $limit: 10 },
      ]),
      SupportCall.aggregate([
        { $match: { createdAt: { $gte: new Date(Date.now() - 30 * 24 * 3600 * 1000) }, disposition: { $ne: "" } } },
        { $group: { _id: "$disposition", n: { $sum: 1 } } },
      ]),
      SupportCall.findOne({ status: "missed", disposition: "" }).sort({ createdAt: 1 }).select("createdAt").lean(),
    ]);
    // Today's calls per hour (answered vs missed). `d` keeps only the current local day's rows.
    const nowParts = new Intl.DateTimeFormat("en", { timeZone: tz || undefined, hour: "numeric", hourCycle: "h23" }).format(new Date());
    const hourly = Array.from({ length: 24 }, (_, h) => ({ hour: h, answered: 0, missed: 0 }));
    const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: tz || undefined, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    hourlyRaw.filter((r) => r._id.d === todayStr).forEach((r) => { if (r._id.missed) hourly[r._id.h].missed += r.n; else hourly[r._id.h].answered += r.n; });
    return {
      success: true,
      stats: {
        today, answeredToday, missedToday, missedOpen, liveNow: live, agentsOnline: online,
        answerRateToday: today ? Math.round((answeredToday / today) * 100) : null,
        avgWaitSeconds: agg[0] ? Math.round(agg[0].avgWait) : null,
        avgDurationSeconds: agg[0] ? Math.round(agg[0].avgDuration) : null,
        hourly, currentHour: Number(nowParts) || 0,
        agentsToday: agentsRaw.map((a) => ({ name: a._id, calls: a.calls, talkSeconds: a.talkSeconds, avgWaitSeconds: Math.round(a.avgWait || 0) })),
        byDisposition: Object.fromEntries(dispRaw.map((d) => [d._id, d.n])),
        oldestMissedMinutes: oldestMissed ? Math.round((Date.now() - new Date(oldestMissed.createdAt).getTime()) / 60000) : 0,
      },
    };
  }
}

// GET /admin/support-calls/ice-config — STUN/TURN for the agent's browser (same service the app uses).
exports.getIceConfig = async (req, res) => {
  try {
    const cfg = buildIceConfig({ userId: String(req.admin._id) });
    res.set("Cache-Control", "no-store");
    res.status(200).json({ success: true, iceServers: cfg.iceServers, ttlSec: cfg.ttlSec });
  } catch (error) {
    res.status(500).json({ success: false, message: "Could not load call configuration." });
  }
};

// GET /admin/support-calls/:id — one call with the caller's profile.
exports.getCall = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const call = await SupportCall.findById(req.params.id).select(PUBLIC).lean();
    if (!call) return res.status(404).json({ success: false, message: "Call not found." });
    const user = await User.findById(call.userId).select("name email phone profilePicture isOnline lastSeen").lean();
    // This caller's other calls, newest first, so the agent sees whether it's a repeat issue.
    const [history, historyTotal] = await Promise.all([
      SupportCall.find({ userId: call.userId, _id: { $ne: call._id } }).sort({ createdAt: -1 }).limit(6).select("status startedAt durationSeconds disposition agentName").lean(),
      SupportCall.countDocuments({ userId: call.userId, _id: { $ne: call._id } }),
    ]);
    res.status(200).json({ success: true, call, user, history, historyTotal });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// PATCH /admin/support-calls/:id { notes?, disposition?, tags? }
exports.updateCall = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const set = {};
    if (req.body.notes !== undefined) set.notes = String(req.body.notes).slice(0, 2000);
    if (req.body.disposition !== undefined) {
      if (!["", "resolved", "follow_up", "escalated", "no_issue", "other"].includes(req.body.disposition)) return res.status(400).json({ success: false, message: "Invalid outcome." });
      set.disposition = req.body.disposition;
    }
    if (Array.isArray(req.body.tags)) set.tags = [...new Set(req.body.tags.map((t) => String(t).trim().toLowerCase().slice(0, 24)).filter(Boolean))].slice(0, 8);
    const call = await SupportCall.findByIdAndUpdate(req.params.id, { $set: set }, { new: true }).select(PUBLIC).lean();
    if (!call) return res.status(404).json({ success: false, message: "Call not found." });
    if (set.disposition) await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, category: "calls", action: `Logged a support call (${call.userName}) as “${set.disposition}”` });
    res.status(200).json({ success: true, call });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/support-calls/:id/callback — tells the caller we noticed the missed call.
exports.callbackNotice = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const call = await SupportCall.findById(req.params.id).select("userId userName");
    if (!call) return res.status(404).json({ success: false, message: "Call not found." });
    await createNotification({ userId: call.userId, title: "Support is ready to help", message: "We saw your missed call. Open Help Center and call us again, or reply in chat.", link: "/help-center", emailCopy: false });
    await SupportCall.updateOne({ _id: call._id, disposition: "" }, { $set: { disposition: "follow_up" } });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/support-calls/caller/:userId — everything an agent wants to see while a call rings or is in progress:
// who they are, how often they've called, and whether they already have a chat open.
exports.getCallerContext = async (req, res) => {
  try {
    if (!isId(req.params.userId)) return res.status(400).json({ success: false, message: "Invalid id." });
    const uid = req.params.userId;
    const { Donor } = require("../../models/formModel");
    const { SupportConversation } = require("../../models/supportMessageModel");
    const [user, donor, total, missed, last, conv] = await Promise.all([
      User.findById(uid).select("name email phone profilePicture isOnline lastSeen createdAt").lean(),
      Donor.findOne({ userId: uid }).select("bloodType district province").lean(),
      SupportCall.countDocuments({ userId: uid }),
      SupportCall.countDocuments({ userId: uid, status: "missed" }),
      SupportCall.findOne({ userId: uid, answeredAt: { $ne: null } }).sort({ createdAt: -1 }).select("startedAt agentName disposition notes").lean(),
      SupportConversation.findOne({ userId: uid }).select("status priority lastMessagePreview lastMessageAt assignedName").lean(),
    ]);
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    res.status(200).json({
      success: true,
      user, donor: donor || null,
      calls: { total, missed, last: last || null },
      chat: conv ? { status: conv.status, priority: conv.priority || "normal", lastMessagePreview: conv.lastMessagePreview || "", lastMessageAt: conv.lastMessageAt, assignedName: conv.assignedName || "" } : null,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
