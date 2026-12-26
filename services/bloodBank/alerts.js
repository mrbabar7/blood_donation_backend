// Telling people what happened to a blood bank request.
//
// `queue` saves the alerts of a step in the step's own transaction. `flush` sends them once
// it is committed, and the job sends what was left behind (a crash, or a push that failed).
// So a step can't be saved without its alert, and an alert can't be sent for a step that was
// rolled back.
const mongoose = require("mongoose");
const Alert = require("../../models/bloodAlertModel");
const Request = require("../../models/bloodBankRequestModel");
const Membership = require("../../models/organizationMembershipModel");
const Block = require("../../models/blockModel");
const User = require("../../models/userMode");
const members = require("../organizations/members");
const { textOf } = require("./alertTexts");

const { WAITING, RESERVED } = Request;
const MINUTE = 60 * 1000;
const LEASE_MS = 2 * MINUTE;
const MAX_ATTEMPTS = 5;

let sender = (n) => require("../../controllers/notificationController").createNotification(n);
/** Tests capture alerts here. Returning undefined means it could not be sent. */
function setSender(fn) {
  sender = fn;
}

// ---- which step tells whom ------------------------------------------------------------------

/** The alerts of a step. `before` is the request as it was, `after` as it is now. */
function alertsOf(type, before, after) {
  const wasReserved = !!before && RESERVED.includes(before.status);
  const staff = (event) => ({ side: "staff", event });
  const person = (event) => ({ side: "requester", event });
  switch (type) {
    case "sent": return [staff(after.urgency === "urgent" ? "new_urgent" : "new_planned")];
    case "answered": return [staff("answered")];
    // Nobody at the bank had looked at it yet: nothing to tell them.
    case "cancelled": return wasReserved ? [staff("cancelled_held")] : before.openedAt ? [staff("cancelled")] : [];
    case "contact_changed": return before.openedAt ? [staff("contact_changed")] : [];
    case "asked": return [person("question")];
    case "held": return [person("held")];
    case "ready": return [person("ready")];
    // Swapping one bag for another while it is held makes no difference to the person.
    case "bags_changed": return before.heldUnits !== after.heldUnits || before.status !== after.status ? [person("bags_changed")] : [];
    case "extended": return [person("extended")];
    case "collected": return [person("collected")];
    case "declined": return [person(wasReserved ? "not_held_any_more" : "declined")];
    case "bank_closed": return [person(wasReserved ? "not_held_any_more" : "bank_unavailable")];
    case "not_answered": return after.closedReason === "no_reply_to_bank" ? [person("no_reply")] : [person("not_answered"), staff("missed")];
    case "not_collected": return [person("not_collected"), staff("not_collected")];
    default: return [];
  }
}

// An alert that waited too long can be wrong by now. These are sent only while true.
const ONLY_WHILE = {
  new_urgent: WAITING, new_planned: WAITING, still_waiting: ["sent", "checking"], try_others: ["sent", "checking"], question: ["needs_info"],
  held: ["held"], ready: ["ready"], collect_soon: RESERVED, bags_changed: RESERVED, extended: RESERVED,
};

async function add(session, requestId, list, now) {
  if (!list.length) return;
  await Alert.insertMany(list.map((a) => ({ ...a, requestId, notBefore: new Date(now), createdAt: new Date(now) })), { session });
}

const queue = (session, type, before, after, now) => add(session, after._id, alertsOf(type, before, after), now);

// ---- sending --------------------------------------------------------------------------------

/** Everyone who may answer requests at the branch, except those the person has blocked or who blocked them. */
async function staffOf(r) {
  const list = await Membership.find({ organizationId: r.organizationId, status: "active" }).select("userId role branchIds branchRoles").lean();
  const ids = list.filter((m) => members.can(m, "reservations.manage", { branchId: r.branchId, type: "bloodbank" })).map((m) => m.userId);
  const blocks = await Block.find({ $or: [{ blockerId: r.userId, blockedId: { $in: ids } }, { blockedId: r.userId, blockerId: { $in: ids } }] }).lean();
  const blocked = new Set(blocks.flatMap((x) => [String(x.blockerId), String(x.blockedId)]));
  return ids.filter((id) => !blocked.has(String(id)));
}

const linkOf = (side, r) => (side === "staff" ? `/organization/blood-requests/${r.organizationId}?id=${r._id}&branchId=${r.branchId}` : `/blood-request/${r._id}`);

/** Sends one alert to everyone who hasn't had it. Only one server at a time. */
async function send(id, now) {
  const a = await Alert.findOneAndUpdate(
    { _id: id, state: "pending", notBefore: { $lte: new Date(now) } },
    { $set: { notBefore: new Date(now + LEASE_MS) }, $inc: { attempts: 1 } },
    { new: true },
  ).lean();
  if (!a) return false;
  const finish = (state) => Alert.updateOne({ _id: a._id }, { $set: { state } });
  const r = await Request.findById(a.requestId).lean();
  if (!r || (ONLY_WHILE[a.event] && !ONLY_WHILE[a.event].includes(r.status))) {
    await finish("skipped");
    return false;
  }
  const to = (a.side === "staff" ? await staffOf(r) : [r.userId]).filter((u) => !a.sentTo.some((x) => String(x) === String(u)));
  const users = await User.find({ _id: { $in: to } }).select("language").lean(); // a closed account gets nothing
  const results = await Promise.allSettled(users.map(async (u) => {
    const sent = await sender({
      userId: u._id,
      ...textOf(a.side, a.event, r, u.language),
      link: linkOf(a.side, r),
      // For the app: which workspace, bank and branch to open. The app asks the server again
      // before it shows anything, so an old alert gives no access.
      data: { event: `blood_${a.event}`, side: a.side, bloodRequestId: String(r._id), organizationId: String(r.organizationId), branchId: String(r.branchId) },
      critical: true,
      emailCopy: a.side === "requester",
    });
    if (sent === undefined) throw new Error("not sent");
    await Alert.updateOne({ _id: a._id }, { $addToSet: { sentTo: u._id } });
  }));
  const failed = results.filter((x) => x.status === "rejected").length;
  if (!failed) await finish("sent");
  else if (a.attempts >= MAX_ATTEMPTS) {
    await finish("failed");
    console.error(`[blood-bank] alert ${a.event} for request ${r._id} could not reach ${failed} person(s)`);
  }
  return !failed;
}

async function sendAll(filter, now) {
  const rows = await Alert.find({ ...filter, state: "pending", notBefore: { $lte: new Date(now) } }).sort({ _id: 1 }).limit(500).select("_id").lean();
  let sent = 0;
  for (const { _id } of rows) {
    // One alert that fails must not hold back the others.
    if (await send(_id, now).catch((err) => { console.error("[blood-bank] alert error:", err.message); return false; })) sent += 1;
  }
  return sent;
}

const working = new Set();
/** Sends a request's new alerts without making the person who acted wait for it. */
function flush(requestId, now = Date.now()) {
  const p = sendAll({ requestId: new mongoose.Types.ObjectId(String(requestId)) }, Math.max(now, Date.now())).catch((err) => console.error("[blood-bank] alert error:", err.message));
  working.add(p);
  p.finally(() => working.delete(p));
}
/** For tests: resolves when everything started so far has been sent. */
const settled = async () => { while (working.size) await Promise.all([...working]); };

/** The job: whatever is still waiting. */
const sendPending = ({ now = Date.now() } = {}) => sendAll({}, now);

module.exports = { queue, add, flush, settled, sendPending, setSender, MAX_ATTEMPTS };
