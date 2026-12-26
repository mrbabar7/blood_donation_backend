// Where an organization stands, in one word that people and Admin can be shown. Nothing here
// is stored: it follows from the status, the branches' licences and the branches' pauses, so
// it can't be out of date.
//
//   active, paused (every branch), licence_expired, suspended, or the organization's own
//   status before it was approved or after it ended.
//
// "Licence expired" is not a suspension: nobody decided against the organization, and an
// approved renewal ends it.
const { isPaused } = require("./branchPause");
const { pktToday } = require("./validation");
const { LICENCE_WARNING_DAYS } = require("./reviewConfig");

const DAY = 24 * 3600 * 1000;
const expiryOf = (b) => (b && b.licence && b.licence.expiryDate) || "";

function licenceState(branch, now) {
  const expiryDate = expiryOf(branch);
  const daysLeft = expiryDate ? Math.round((Date.parse(expiryDate) - Date.parse(pktToday(now))) / DAY) : null;
  return { expiryDate, daysLeft, state: daysLeft === null || daysLeft <= 0 ? "expired" : daysLeft <= LICENCE_WARNING_DAYS ? "expiring" : "valid" };
}

/** `branches` are the organization's branches; closed ones are ignored. */
function standingOf(org, branches, now = Date.now()) {
  if (!org) return null;
  if (org.status === "suspended") return org.suspension && org.suspension.code === "licence_expired" ? "licence_expired" : "suspended";
  if (org.status !== "verified") return org.status;
  const open = (branches || []).filter((b) => b.status === "active");
  if (open.length && open.every((b) => licenceState(b, now).state === "expired")) return "licence_expired";
  if (open.length && open.every(isPaused)) return "paused";
  return "active";
}

/** The standing of each organization, by id. */
async function standingsOf(orgs, now = Date.now()) {
  const Branch = require("../../models/organizationBranchModel");
  const list = orgs.filter(Boolean);
  const branches = list.length ? await Branch.find({ organizationId: { $in: list.map((o) => o._id) }, status: "active" }).select("organizationId status licence.expiryDate pauses").lean() : [];
  return new Map(list.map((o) => [String(o._id), standingOf(o, branches.filter((b) => String(b.organizationId) === String(o._id)), now)]));
}

module.exports = { licenceState, standingOf, standingsOf };
