// Requests already made with the new engine (engine "v2"). They stay reachable, and
// their deadlines keep running, after the REQUEST_LIFECYCLE_V2 switch goes off: a
// person in the middle of a donation never loses it (see flag.js).
// Read-only, indexed lookups. BloodRequest holds new-engine requests only.
const { DonationRequest, Donor } = require("../../models/formModel");
const BloodRequest = require("../../models/bloodRequestModel");
const { ENGINE_V2, LEGACY_STATUS_FOR_V2 } = require("./statuses");

/** Whether this user is the seeker or the donor of any new-engine request. */
async function userHasLifecycleRequests(userId) {
  if (await BloodRequest.exists({ seekerId: userId })) return true;
  const donor = await Donor.findOne({ userId }).select("_id").lean();
  if (!donor) return false;
  return !!(await DonationRequest.exists({ engine: ENGINE_V2, donorId: donor._id, status: LEGACY_STATUS_FOR_V2 }));
}

/** Whether the server holds any new-engine request at all (the worker asks while off). */
const anyLifecycleRequests = async () => !!(await BloodRequest.exists({}));

module.exports = { userHasLifecycleRequests, anyLifecycleRequests };
