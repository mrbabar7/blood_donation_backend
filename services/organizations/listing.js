// Public listings (F2). Approval publishes a listing linked to the verified organization
// and branch, and the listing follows the organization: hidden while suspended or while a
// licence is out of date, shown again when reinstated.
const BloodBank = require("../../models/bankModel");
const Organization = require("../../models/organizationModel");
const Branch = require("../../models/organizationBranchModel");
const config = require("./config");
const { isPaused } = require("./branchPause");
const { invalidate } = require("../../utils/ttlCache");

// Public directory caches (utils/directoryList.js, DirectoryCounts.js), cleared whenever
// a listing's visibility changes so a suspension takes effect at once on this server.
function clearDirectoryCaches() {
  for (const key of ["directory:bloodbanks:geo", "directory:ambulances:geo", "directory:hospitals:geo", "directory:counts"]) invalidate(key);
}

// Where each organization type's public listings live.
const LISTING_MODELS = {
  bloodbank: () => BloodBank,
  ambulance: () => require("../../models/ambulanceModel"),
  hospital: () => require("../../models/hospitalModel"),
};
/** The listing model of an organization type (blood banks when unknown, as before). */
const listingModelFor = (type) => (LISTING_MODELS[type] || LISTING_MODELS.bloodbank)();

/** Mongo filter every public directory query uses. */
const PUBLIC_LISTING_FILTER = Object.freeze({
  isVerified: true,
  isSuspended: { $ne: true },
  organizationId: { $type: "objectId" },
});

// Fields of a stored listing the public never sees: who owns it and internal state.
const PRIVATE_LISTING_FIELDS = ["user", "suspendReason", "isSuspended", "stockRevision", "__v"];

/** A listing as shown to people searching (F7). */
function publicListing(doc) {
  if (!doc) return doc;
  const out = { ...doc };
  for (const k of PRIVATE_LISTING_FIELDS) delete out[k];
  return out;
}

/** Whether a listing may be shown to the public and take requests. */
function isPublicListing(bank) {
  return !!bank && !!bank.organizationId && bank.isVerified === true && bank.isSuspended !== true;
}

const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

function timingOf(branch) {
  if (branch.open24h) return "Open 24 hours";
  if (branch.openMinutes != null && branch.closeMinutes != null) return `${hhmm(branch.openMinutes)} to ${hhmm(branch.closeMinutes)}`;
  return "";
}

/**
 * Brings the organization's public listings in line with its status: one listing per
 * branch. Creates a branch's listing the first time it can be public. A listing is public
 * only while the organization is verified, the branch is active and its licence is in
 * date. Safe to call any number of times.
 */
async function syncListing(app, { now = Date.now() } = {}) {
  if (!app || !app.organizationId) return null;
  const org = await Organization.findById(app.organizationId).lean();
  if (!org) return null;
  const main = app.branchId
    ? await Branch.findById(app.branchId).lean()
    : await Branch.findOne({ organizationId: org._id, isMain: true }).lean();
  if (!main) return null;

  const owner = await ownerUserId(org._id, app.applicantId);
  const branches = await Branch.find({ organizationId: org._id, status: { $in: ["active", "under_review", "closed"] } }).lean();
  let mainListing = null;
  for (const b of branches) {
    const saved = await syncBranch(org, b, { now, ownerId: owner, clearCaches: false });
    if (String(b._id) === String(main._id)) mainListing = saved;
  }
  clearDirectoryCaches();
  return mainListing;
}

async function ownerUserId(orgId, fallback = null) {
  const Membership = require("../../models/organizationMembershipModel");
  const m = await Membership.findOne({ organizationId: orgId, role: "owner", status: "active" }).select("userId").lean();
  return m ? m.userId : fallback;
}

/** Why a branch's listing is hidden, or "" when it may be public. */
function hiddenReason(org, branch, now) {
  if (org.status === "suspended") return (org.suspension && org.suspension.reason) || "Suspended";
  if (org.status !== "verified") return "Not verified";
  if (branch.status === "closed") return "Branch closed";
  if (branch.status !== "active") return "Branch not verified";
  if (isPaused(branch)) return "Branch paused";
  if (!branch.licence || !branch.licence.expiryDate || branch.licence.expiryDate <= pktToday(now)) return "Branch licence expired";
  return "";
}

const pktToday = (now) => new Date(now + 5 * 3600 * 1000).toISOString().slice(0, 10);

/** One branch's listing. Creates it only when the branch can be public. */
async function syncBranch(org, branch, { now = Date.now(), ownerId = null, clearCaches = true } = {}) {
  const Model = listingModelFor(org.type);
  const ambulance = org.type === "ambulance";
  const hospital = org.type === "hospital";
  const existing = await Model.findOne({ branchId: branch._id }).select("_id").lean();
  const reason = hiddenReason(org, branch, now);
  if (!existing && reason) return null;
  const visibility = reason
    ? { isVerified: false, isSuspended: true, suspendReason: reason, suspendedAt: new Date(now) }
    : { isVerified: true, isSuspended: false, suspendReason: "", suspendedAt: null };
  const legalForm = config.LEGAL_FORMS.find((f) => f.key === org.legalForm);
  const orgName = org.tradingName || org.legalName;
  const details = {
    name: branch.isMain ? orgName : `${orgName} (${branch.name})`,
    orgType: legalForm ? legalForm.label : ambulance ? "Ambulance service" : hospital ? "Hospital" : "Blood bank",
    timing: timingOf(branch) || "See opening days",
    phone: branch.phone,
    category: [ambulance ? "Ambulance" : hospital ? "Hospital" : "Blood bank"],
    operatingDays: branch.operatingDays || [],
    address: [branch.address.fullAddress, branch.address.city, branch.address.province].filter(Boolean).join(", "),
    addressDetails: { province: branch.address.province, city: branch.address.city, fullAddress: branch.address.fullAddress, source: "manual" },
    location: { latitude: branch.location.latitude, longitude: branch.location.longitude },
    open24h: !!branch.open24h,
    openMinutes: branch.open24h ? null : branch.openMinutes,
    closeMinutes: branch.open24h ? null : branch.closeMinutes,
  };
  const owner = ownerId || (await ownerUserId(org._id));
  if (!existing && !owner) return null;
  if (hospital) {
    // Hospital listings show departments as categories and carry what the public search
    // filters on; services/organizations/hospitalCare.js keeps them current.
    const care = await require("./hospitalCare").listingFacts(branch._id);
    Object.assign(details, care, { category: care.departmentLabels.length ? care.departmentLabels : ["Hospital"], orgType: hospitalSector(org) });
    delete details.departmentLabels;
  }
  const saved = await Model.findOneAndUpdate(
    { branchId: branch._id },
    {
      $set: { ...details, ...visibility, organizationId: org._id },
      $setOnInsert: { user: owner },
    },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  ).lean();
  if (clearCaches) clearDirectoryCaches();
  return saved;
}

// The hospital listing's sector, from the legal form.
function hospitalSector(org) {
  if (org.legalForm === "government") return "Government";
  if (["trust", "society", "not_for_profit_company"].includes(org.legalForm)) return "Trust / Charitable";
  return "Private";
}

/** Syncs every branch of an organization (after a branch is added, changed or closed). */
async function syncOrganization(orgId, { now = Date.now() } = {}) {
  const org = await Organization.findById(orgId).lean();
  if (!org) return;
  const owner = await ownerUserId(org._id);
  const branches = await Branch.find({ organizationId: org._id }).lean();
  for (const b of branches) await syncBranch(org, b, { now, ownerId: owner, clearCaches: false });
  clearDirectoryCaches();
}

module.exports = {
  listingModelFor,
  publicListing,
  PRIVATE_LISTING_FIELDS,
  PUBLIC_LISTING_FILTER,
  isPublicListing,
  syncListing,
  syncBranch,
  syncOrganization,
  hiddenReason,
  clearDirectoryCaches,
};
