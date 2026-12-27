// Pausing one branch without closing it: no new requests, and it isn't shown to the public.
// The owner pauses their own branch, for example during a power cut. The platform can pause
// a branch too, for a problem at one place that isn't a reason to suspend the organization.
// Both can be in force at once, and only the side that paused can lift its own.
//
// Requests nobody answered yet are closed so people can look elsewhere. Blood already held
// can still be collected, unless the platform stops that as well.
//
// Used by the Blood Bank only. The record and the check are not specific to blood.
const mongoose = require("mongoose");
const Branch = require("../../models/organizationBranchModel");
const Organization = require("../../models/organizationModel");

const failure = (...args) => new (require("./applications").ApplicationError)(...args);
const nameOf = (org) => org.tradingName || org.legalName;

const on = (branch, side) => !!(branch && branch.pauses && branch.pauses[side] && branch.pauses[side].at);
/** Who paused the branch: "platform" (also when both did), "owner" or "". */
const pausedBy = (branch) => (on(branch, "platform") ? "platform" : on(branch, "owner") ? "owner" : "");
const isPaused = (branch) => !!pausedBy(branch);

/** Whether branches of this organization can be paused at all. */
const available = (org) => org.type === "bloodbank";

function view(branch, { platform = false } = {}) {
  const side = (k) => {
    if (!on(branch, k)) return null;
    const { at, by, reason } = branch.pauses[k];
    return { at, reason, ...(k === "platform" ? { stopCollections: !!branch.pauses.platform.stopCollections } : {}), ...(platform ? { by: by ? String(by) : null } : {}) };
  };
  return { paused: isPaused(branch), pausedByOwner: side("owner"), pausedByPlatform: side("platform") };
}

function reasonOf(body, min) {
  const reason = String(body.reason || "").trim().slice(0, 500);
  if (reason.length < min) throw failure(400, "INVALID", "Some details need fixing.", { reason: `Say why (at least ${min} characters).` });
  return reason;
}

/** Saves the pause, only if this side hadn't paused already. Everything after it can be repeated. */
async function pause(org, branch, side, details, { actor = null, now }) {
  const saved = await Branch.findOneAndUpdate(
    { _id: branch._id, status: "active", [`pauses.${side}.at`]: null },
    { $set: { [`pauses.${side}`]: { at: new Date(now), ...details } } },
    { new: true },
  ).lean();
  if (!saved) throw failure(409, "ALREADY_PAUSED", "This branch is already paused, or it was closed.");
  const requestsClosed = await require("./typeHooks").closeForBranch(org, branch._id, "branch_paused", { now, held: !!details.stopCollections });
  await after(org, saved, "branch_paused", { side, reason: details.reason, requestsClosed }, actor, now);
  return { branch: saved, requestsClosed };
}

async function resume(org, branch, side, { actor = null, now }) {
  // Only the pause that was read is lifted, so a new one made in between stays.
  const saved = await Branch.findOneAndUpdate(
    { _id: branch._id, status: "active", [`pauses.${side}.at`]: { $ne: null, $eq: branch.pauses && branch.pauses[side] ? branch.pauses[side].at : null } },
    { $unset: { [`pauses.${side}`]: 1 } },
    { new: true },
  ).lean();
  if (!saved) throw failure(409, "NOT_PAUSED", side === "owner" && on(branch, "platform") ? "Our team paused this branch. Contact us to resume it." : "This branch isn't paused.");
  await after(org, saved, "branch_resumed", { side }, actor, now);
  return { branch: saved };
}

async function after(org, branch, type, data, actor, now) {
  await require("./listing").syncOrganization(org._id, { now });
  await require("./activity").record({ organizationId: org._id, branchId: branch._id, type, actor, data: { name: branch.name, ...data } });
  const paused = type === "branch_paused";
  await require("./members").notifyMembers(org._id, {
    title: paused ? "A branch is paused" : isPaused(branch) ? "A branch is still paused" : "A branch is open for requests again",
    message: paused
      ? `${branch.name} was paused by ${data.side === "owner" ? "the owner" : "the platform team"}. New requests are stopped.${data.reason ? ` Reason: ${data.reason}` : ""}`
      : isPaused(branch) ? `One pause of ${branch.name} was lifted, but another is still in force.` : `${branch.name} can take requests again.`,
    link: `/organization/branches/${org._id}`,
    roles: ["owner", "manager"],
    exceptUserId: actor ? actor._id : null,
  });
}

// ---- the platform's side (Admin) ------------------------------------------------------------

let audit = (entry) => require("../../controllers/admin/auditLogController").writeAuditLog(entry);
/** Tests capture audit entries here. */
function setAuditWriter(fn) {
  audit = fn;
}

async function forAdmin(orgId, branchId) {
  const ok = mongoose.isValidObjectId(orgId) && mongoose.isValidObjectId(branchId);
  const org = ok ? await Organization.findOne({ _id: orgId, status: { $in: ["verified", "suspended"] } }).lean() : null;
  const branch = org && available(org) && !(await require("../bloodBank/oldRecords").isOld(org._id)) ? await Branch.findOne({ _id: branchId, organizationId: org._id }).lean() : null;
  if (!branch) throw failure(404, "NOT_FOUND", "Branch not found.");
  return { org, branch };
}

async function pauseByPlatform(admin, orgId, branchId, body = {}, { now = Date.now() } = {}) {
  const { org, branch } = await forAdmin(orgId, branchId);
  const reason = reasonOf(body, 10);
  const stopCollections = body.stopCollections === true;
  const done = await pause(org, branch, "platform", { by: admin._id, reason, stopCollections }, { now });
  await audit({ actorId: admin._id, actorName: admin.name, action: `Paused the branch ${branch.name} of ${nameOf(org)}${stopCollections ? " and stopped collections" : ""}: ${reason}`, category: "verification" });
  return { ...view(done.branch, { platform: true }), requestsClosed: done.requestsClosed };
}

async function resumeByPlatform(admin, orgId, branchId, { now = Date.now() } = {}) {
  const { org, branch } = await forAdmin(orgId, branchId);
  // As for a suspension: whoever paused it doesn't lift their own decision.
  if (on(branch, "platform") && String(branch.pauses.platform.by) === String(admin._id)) throw failure(403, "SAME_ADMIN", "A different admin must resume a branch you paused.");
  await require("./conflict").requireNoConflict(admin, { organizationId: org._id });
  const done = await resume(org, branch, "platform", { now });
  await audit({ actorId: admin._id, actorName: admin.name, action: `Resumed the branch ${branch.name} of ${nameOf(org)}`, category: "verification" });
  return view(done.branch, { platform: true });
}

module.exports = { isPaused, pausedBy, available, view, reasonOf, pause, resume, pauseByPlatform, resumeByPlatform, setAuditWriter };
