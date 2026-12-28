// The Calls screen: calls between users and calls to the support team in one list, each row
// from the point of view of the person who reads it.
const mongoose = require("mongoose");
const Call = require("../models/callModel");
const SupportCall = require("../models/supportCallModel");
const User = require("../models/userMode");
const { DELETED_NAME } = require("../utils/deletedAccount");
const { olderThanFilter, buildDescPage } = require("../utils/chatPagination");

const str = (v) => (v == null ? "" : String(v));
const CANCELLED = ["caller_cancelled", "caller_lost", "superseded"];

/** answered | missed | declined | busy | no_answer | cancelled | failed | ringing | ongoing */
function outcomeOf(c, outgoing) {
  if (c.status === "completed") return "answered";
  // Calls answered before connections were tracked have no live marker: they are simply over
  if (c.status === "accepted") return c.liveUsers && c.liveUsers.length ? "ongoing" : "answered";
  if (c.status === "rejected") return "declined";
  if (c.status === "missed") return !outgoing ? "missed" : CANCELLED.includes(c.endReason) ? "cancelled" : "no_answer";
  if (c.status === "busy") return outgoing ? "busy" : "missed";
  return c.status;
}

function serializeCall(c, userId, usersById) {
  const outgoing = str(c.callerId) === str(userId);
  const otherUserId = str(outgoing ? c.calleeId : c.callerId);
  const other = usersById.get(otherUserId);
  return {
    _id: c._id,
    kind: "personal",
    requestId: c.requestId,
    otherUserId,
    otherName: other ? other.name || "" : DELETED_NAME,
    // No account to call back any more
    otherDeleted: !other,
    otherProfilePicture: (other && other.profilePicture) || "",
    direction: outgoing ? "outgoing" : "incoming",
    outcome: outcomeOf(c, outgoing),
    durationSeconds: c.durationSeconds || 0,
    createdAt: c.createdAt,
    // Lets the app keep the newer copy when a live update and a page cross paths.
    updatedAt: c.updatedAt,
  };
}

const SUPPORT_OUTCOME = { completed: "answered", active: "ongoing", ringing: "ringing", missed: "no_answer", cancelled: "cancelled" };
const serializeSupportCall = (c) => ({
  _id: c._id,
  kind: "support",
  agentName: c.agentName || "",
  direction: "outgoing",
  outcome: SUPPORT_OUTCOME[c.status] || "failed",
  durationSeconds: c.durationSeconds || 0,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

const usersOf = async (ids) =>
  new Map((await User.find({ _id: { $in: [...new Set(ids.map(str))] } }).select("name profilePicture").lean()).map((u) => [str(u._id), u]));

/** One page, newest first. `missed`: only calls this person missed. */
async function page(userId, { limit, cursor = null, missed = false }) {
  const older = cursor ? olderThanFilter(cursor, (id) => new mongoose.Types.ObjectId(id)) : {};
  const newest = (q) => q.sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean();
  const who = missed ? { calleeId: userId, status: { $in: ["missed", "busy"] } } : { $or: [{ callerId: userId }, { calleeId: userId }] };
  const [calls, support] = await Promise.all([
    newest(Call.find({ $and: [who, older], deletedFor: { $ne: userId } })),
    missed ? [] : newest(SupportCall.find({ $and: [{ userId, hiddenForUser: { $ne: true } }, older] })),
  ]);
  const rows = [...calls, ...support.map((c) => ({ ...c, isSupport: true }))]
    .sort((a, b) => b.createdAt - a.createdAt || (str(a._id) < str(b._id) ? 1 : -1))
    .slice(0, limit + 1);
  const { items, hasMore, nextCursor } = buildDescPage(rows, limit);
  const users = await usersOf(items.filter((c) => !c.isSupport).map((c) => (str(c.callerId) === str(userId) ? c.calleeId : c.callerId)));
  return {
    calls: items.map((c) => (c.isSupport ? serializeSupportCall(c) : serializeCall(c, userId, users))),
    pagination: { limit, hasMore, nextCursor },
  };
}

/** Hides one call from this person's own list. False when it is not theirs. */
async function hide(userId, id) {
  const own = await Call.updateOne({ _id: id, $or: [{ callerId: userId }, { calleeId: userId }] }, { $addToSet: { deletedFor: userId }, });
  if (own.matchedCount) return true;
  // Straight to the collection: staff pages don't need to refresh for this
  const support = await SupportCall.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(String(id)), userId: new mongoose.Types.ObjectId(String(userId)) },
    { $set: { hiddenForUser: true } },
  );
  return support.matchedCount > 0;
}

/** Clears this person's own list. A call that is going on stays. */
async function hideAll(userId) {
  await Call.updateMany(
    { $or: [{ callerId: userId }, { calleeId: userId }], liveUsers: { $exists: false }, deletedFor: { $ne: userId } },
    { $addToSet: { deletedFor: userId } },
  );
  await SupportCall.collection.updateMany(
    { userId: new mongoose.Types.ObjectId(String(userId)), status: { $nin: ["ringing", "active"] } },
    { $set: { hiddenForUser: true } },
  );
}

const emit = (...a) => require("./socketService").emitToUser(...a);

/** Sends the changed row to both people. Called after the change is stored. */
async function publish(call) {
  try {
    if (!call) return;
    const plain = typeof call.toObject === "function" ? call.toObject() : call;
    const users = await usersOf([plain.callerId, plain.calleeId]);
    const hidden = (plain.deletedFor || []).map(str);
    for (const id of [str(plain.callerId), str(plain.calleeId)]) {
      if (!hidden.includes(id)) emit(id, "call:history:update", { call: serializeCall(plain, id, users) });
    }
  } catch (err) {
    console.error("[call] history update failed:", err.message);
  }
}
const publishSupport = (call) => emit(String(call.userId), "call:history:update", { call: serializeSupportCall(call) });

module.exports = { page, hide, hideAll, publish, publishSupport, serializeCall, serializeSupportCall, usersOf };
