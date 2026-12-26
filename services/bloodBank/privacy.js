// Personal details in blood bank requests don't stay longer than needed.
//
// What goes: the person's name, phone number and hospital, the questions and answers, and
// what the bank wrote to them. What stays: the blood, the times, the steps and which bags
// were given, so blood can still be traced.
const Request = require("../../models/bloodBankRequestModel");
const Requester = require("../../models/bloodRequesterModel");
const Key = require("../../models/bloodActionKeyModel");
const User = require("../../models/userMode");
const { isOn, ready } = require("./switch");
const { DAY } = require("./rules");

async function erase(filter, now) {
  const r = await Request.updateMany(
    { ...filter, open: false, erasedAt: null },
    { $set: { contactName: "", contactPhone: "", hospital: "", questions: [], closedNote: "", "history.$[to].note": "", erasedAt: new Date(now) }, $inc: { revision: 1 } },
    { arrayFilters: [{ "to.type": "declined" }] },
  );
  return r.modifiedCount;
}

/** Closed long enough ago: each request keeps the number of days it was sent with. */
async function eraseOld({ now = Date.now() } = {}) {
  return erase({ $expr: { $lte: ["$closedAt", { $subtract: [new Date(now), { $multiply: [{ $ifNull: ["$limits.contactDays", 30] }, DAY] }] }] } }, now);
}

/** The account is being deleted: open requests end, held bags go back, details are erased at once. */
async function forgetPerson(userId, { now = Date.now() } = {}) {
  if (!isOn()) return 0;
  await ready();
  await require("./requests").closeForPerson(userId, { now });
  const n = await erase({ userId }, now);
  await Promise.all([Requester.deleteOne({ _id: userId }), Key.deleteMany({ actorId: userId })]);
  return n;
}

/** For the account deletion routes: a problem here must not stop the deletion. The job tries again. */
const forgetPersonQuietly = (userId) => forgetPerson(userId).catch((err) => { console.error("[blood-bank] requests of a deleted account not cleaned yet:", err.message); return 0; });

/** Daily: old details, and requests whose person no longer has an account. */
async function runDaily({ now = Date.now() } = {}) {
  let erased = await eraseOld({ now });
  const people = await Request.distinct("userId", { erasedAt: null });
  const alive = new Set((await User.find({ _id: { $in: people } }).select("_id").lean()).map((u) => String(u._id)));
  for (const id of people) if (!alive.has(String(id))) erased += await forgetPersonQuietly(id);
  return erased;
}

module.exports = { eraseOld, forgetPerson, forgetPersonQuietly, runDaily };
