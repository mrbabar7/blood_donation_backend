// Figures about blood requests and bags for a period: a bank's own report, and the measure
// of answering time that the platform's monitoring shares.
const mongoose = require("mongoose");
const BloodRequest = require("../../models/bloodBankRequestModel");
const Operation = require("../../models/bloodStockOperationModel");
const members = require("../organizations/members");
const { ApplicationError } = require("../organizations/applications");
const { pktToday } = require("../organizations/validation");
const { DECLINE_REASONS } = require("./requests");
const { ready } = require("./setup");
const { DAY } = require("./rules");

// When the bank answered a request: it held blood, or said that it can't provide it.
const ANSWERED_AT = {
  $ifNull: ["$heldAt", { $cond: [{ $and: [{ $eq: ["$status", "not_provided"] }, { $in: ["$closedReason", DECLINE_REASONS] }] }, "$closedAt", null] }],
};
/** How long each answered request waited, shortest first: { o: organization, mins }. */
const answerTimes = (match) =>
  BloodRequest.aggregate([
    { $match: match },
    { $project: { o: "$organizationId", mins: { $divide: [{ $subtract: [ANSWERED_AT, "$createdAt"] }, 60000] } } },
    { $match: { mins: { $ne: null } } },
    { $sort: { mins: 1 } },
  ]);
const median = (list) => (list.length ? Math.round(list[Math.floor(list.length / 2)].mins) : null);

const PERIODS = [7, 30, 90];

/** The last `days` days, today included, of the branches this person runs. */
async function forBank(user, orgId, { branchId = null, days = 30, now = Date.now() } = {}) {
  await ready();
  if (branchId && !mongoose.isValidObjectId(branchId)) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  const { org, membership } = await members.requireOrgPermission(user._id, orgId, "reports.view", { branchId });
  if (org.type !== "bloodbank") throw new ApplicationError(404, "NOT_FOUND", "This isn't part of this organization.");
  const n = PERIODS.includes(Number(days)) ? Number(days) : 30;
  const since = new Date(Date.parse(`${pktToday(now)}T00:00:00+05:00`) - (n - 1) * DAY);
  const own = membership.branchIds || [];
  const scope = { organizationId: org._id, ...(branchId ? { branchId: new mongoose.Types.ObjectId(String(branchId)) } : own.length ? { branchId: { $in: own } } : {}) };
  const asked = { ...scope, createdAt: { $gte: since } };
  const count = (match, key, units = 1) => [{ $match: match }, { $group: { _id: key, n: { $sum: units } } }];
  const [statuses, answers, groups, reasons, moves] = await Promise.all([
    BloodRequest.aggregate(count(asked, "$status")),
    answerTimes(asked),
    BloodRequest.aggregate(count(asked, "$bloodGroup")),
    BloodRequest.aggregate(count({ ...asked, status: "not_provided" }, "$closedReason")),
    Operation.aggregate(count({ ...scope, type: { $in: ["received", "issued", "discarded", "expired"] }, at: { $gte: since } }, "$type", "$units")),
  ]);
  const of = (rows, id) => (rows.find((r) => r._id === id) || {}).n || 0;
  const named = (rows) => rows.sort((a, b) => b.n - a.n || String(a._id).localeCompare(String(b._id))).map((r) => ({ key: r._id || "unspecified", n: r.n }));
  return {
    days: n,
    since,
    requests: {
      received: statuses.reduce((a, r) => a + r.n, 0),
      open: [...BloodRequest.WAITING, ...BloodRequest.RESERVED].reduce((a, s) => a + of(statuses, s), 0),
      ...Object.fromEntries(Object.entries({ collected: "collected", notProvided: "not_provided", notAnswered: "not_answered", notCollected: "not_collected", cancelled: "cancelled" }).map(([k, s]) => [k, of(statuses, s)])),
      medianAnswerMinutes: median(answers),
      groups: named(groups),
      notProvidedReasons: named(reasons),
    },
    bags: Object.fromEntries(["received", "issued", "discarded", "expired"].map((t) => [t, of(moves, t)])),
  };
}

module.exports = { ANSWERED_AT, answerTimes, median, forBank };
