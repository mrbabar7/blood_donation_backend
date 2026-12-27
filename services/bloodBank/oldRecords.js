// Blood banks approved on the form used before the current registration are not part of the
// Blood Bank service. Their records stay in the database untouched, but they are never
// listed, never take requests, open no workspace and don't stop the same organization from
// registering again. Read from the application each time, so nothing has to be migrated.
const { cached } = require("../../utils/ttlCache");
const { BLOOD_FORM } = require("../organizations/identityFiles");

const CACHE_KEY = "bloodbank:old-organizations";
// Every new application is on the current form, so this list never grows.
const CACHE_MS = 10 * 60 * 1000;

/** Applications of the old form that were sent. A draft moves to the current form when it is edited. */
const OLD_APPLICATIONS = Object.freeze({ type: "bloodbank", form: { $ne: BLOOD_FORM }, status: { $ne: "draft" } });
const isOldApplication = (app) => !!app && app.type === "bloodbank" && app.form !== BLOOD_FORM && app.status !== "draft";

/** Ids of the old blood banks. */
function ids() {
  return cached(CACHE_KEY, CACHE_MS, async () => {
    const Organization = require("../../models/organizationModel");
    const Application = require("../../models/organizationApplicationModel");
    const rows = await Organization.aggregate([
      { $match: { type: "bloodbank" } },
      { $lookup: { from: Application.collection.name, localField: "applicationId", foreignField: "_id", as: "app" } },
      { $match: { "app.form": { $ne: BLOOD_FORM }, "app.status": { $ne: "draft" } } },
      { $project: { _id: 1 } },
    ]);
    return rows.map((r) => r._id);
  });
}

const isOld = async (organizationId) => (await ids()).some((id) => String(id) === String(organizationId));

/** The rows whose organization isn't an old blood bank. */
async function withoutOld(rows, organizationIdOf) {
  const old = new Set((await ids()).map(String));
  return rows.filter((r) => !old.has(String(organizationIdOf(r))));
}

/** The public listing filter, for blood banks. */
async function publicFilter() {
  const { PUBLIC_LISTING_FILTER } = require("../organizations/listing");
  return { ...PUBLIC_LISTING_FILTER, organizationId: { ...PUBLIC_LISTING_FILTER.organizationId, $nin: await ids() } };
}

/**
 * Registration and licence numbers must be unique. An old record that holds one of these
 * lets go of it, so the organization can register again. Nothing else in it changes.
 */
async function release({ registrationKey = "", licenceKey = "" }) {
  const old = await ids();
  if (!old.length) return;
  const Organization = require("../../models/organizationModel");
  if (registrationKey) await Organization.updateMany({ _id: { $in: old }, dedupeActive: true, registrationKey }, { $set: { dedupeActive: false } });
  if (licenceKey) await require("../../models/organizationBranchModel").updateMany({ organizationId: { $in: old }, dedupeActive: true, "licence.key": licenceKey }, { $set: { dedupeActive: false } });
}

module.exports = { OLD_APPLICATIONS, isOldApplication, ids, isOld, withoutOld, publicFilter, release };
