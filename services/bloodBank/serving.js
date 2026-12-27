// The one question every new request and every hold asks: may this branch serve the public
// right now? Asked on the server each time, so a screen that was opened earlier can't get
// around a suspension or an expired licence.
const Organization = require("../../models/organizationModel");
const Branch = require("../../models/organizationBranchModel");
const { isPaused } = require("../organizations/branchPause");
const { pktToday } = require("../organizations/validation");
const { ApplicationError } = require("../organizations/applications");
const { isOld } = require("./oldRecords");

/** An organization is "verified" only after its documents and video check were approved. */
const mayServe = async (org, branch, now) =>
  !!org && !!branch && org.type === "bloodbank" && org.status === "verified" && branch.status === "active" && !isPaused(branch) &&
  String(branch.organizationId) === String(org._id) && !!branch.licence && branch.licence.expiryDate > pktToday(now) &&
  !(await isOld(org._id));

/** The bank and branch, or an error a person can read. */
async function requireServing(branchId, now, session = null) {
  const branch = await Branch.findById(branchId).session(session).lean();
  const org = branch ? await Organization.findById(branch.organizationId).session(session).lean() : null;
  if (!org || org.type !== "bloodbank" || (await isOld(org._id))) throw new ApplicationError(404, "NOT_FOUND", "Blood bank not found.");
  if (!(await mayServe(org, branch, now))) throw new ApplicationError(409, "BANK_NOT_SERVING", "This blood bank isn't taking requests right now.");
  return { org, branch };
}

/**
 * Blood already held may still be handed over while a bank is suspended, a branch is paused
 * or a licence has expired: people were told to come. The platform can stop that as well.
 */
const collectionsStopped = (org, branch) =>
  !!(org && org.status === "suspended" && org.suspension && org.suspension.stopCollections) || !!(branch && branch.pauses && branch.pauses.platform && branch.pauses.platform.at && branch.pauses.platform.stopCollections);

module.exports = { mayServe, requireServing, collectionsStopped };
