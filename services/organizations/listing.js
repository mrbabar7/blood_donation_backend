// Public blood bank listings (F2 legacy policy).
//
// Only blood banks that passed the blood bank review are public. Approval publishes a
// listing (a BloodBank record linked to the verified organization and branch), and the
// listing follows the organization: hidden while suspended, shown again when reinstated.
//
// Listings created with the old form have no organizationId. They stay in the database
// untouched, but are never shown in Find Services, never counted publicly and never take
// reservations. Their owners re-register through Other Services.
//
// Only blood banks are affected; older hospital and ambulance listings stay public as
// directory entries (call or visit), and only verified organizations take requests.
const BloodBank = require("../../models/bankModel");
const Organization = require("../../models/organizationModel");
const Branch = require("../../models/organizationBranchModel");
const config = require("./config");
const { invalidate } = require("../../utils/ttlCache");

// Public directory caches (utils/directoryList.js, DirectoryCounts.js), cleared whenever
// a listing's visibility changes so a suspension takes effect at once on this server.
function clearDirectoryCaches() {
  for (const key of ["directory:bloodbanks", "directory:bloodbanks:geo", "directory:ambulances", "directory:ambulances:geo", "directory:ambulances:bookable", "directory:ambulances:bookable:geo", "directory:hospitals", "directory:hospitals:geo", "directory:hospitals:bookable", "directory:hospitals:bookable:geo", "directory:counts"]) invalidate(key);
}

// Where each organization type's public listings live.
const LISTING_MODELS = {
  bloodbank: () => BloodBank,
  ambulance: () => require("../../models/ambulanceModel"),
  hospital: () => require("../../models/hospitalModel"),
};
/** The listing model of an organization type (blood banks when unknown, as before). */
const listingModelFor = (type) => (LISTING_MODELS[type] || LISTING_MODELS.bloodbank)();

/**
 * Mongo filter for the listings a person created with the old forms. Blood bank and
 * ambulance listings record the account; hospital listings were tied to its email.
 */
async function legacyOwnerFilter(type, userId) {
  if (type !== "hospital") return { user: userId };
  const User = require("../../models/userMode");
  const u = await User.findById(userId).select("email").lean();
  return u && u.email ? { email: String(u.email).toLowerCase() } : { _id: null };
}

/** Mongo filter every public blood bank query uses. */
const PUBLIC_BLOOD_BANK_FILTER = Object.freeze({
  isVerified: true,
  isSuspended: { $ne: true },
  organizationId: { $type: "objectId" },
});

const isLegacyBloodBank = (bank) => !!bank && !bank.organizationId;

// Fields of a stored listing the public never sees: who owns it and internal state.
const PRIVATE_LISTING_FIELDS = ["user", "suspendReason", "isSuspended", "__v"];

/** A blood bank listing as shown to people searching (F7). */
function publicBloodBank(doc) {
  if (!doc) return doc;
  const out = { ...doc };
  for (const k of PRIVATE_LISTING_FIELDS) delete out[k];
  return out;
}

/**
 * An ambulance listing as shown to the public. Listings of verified ambulance services
 * take emergency requests in the app (`bookable`); older listings stay as phone-only
 * entries, as before, and keep their owner id so the old owner screen still works.
 */
function publicAmbulance(doc) {
  if (!doc) return doc;
  const out = { ...doc };
  for (const k of ["suspendReason", "isSuspended", "__v"]) delete out[k];
  if (out.organizationId) delete out.user;
  out.bookable = !!doc.organizationId;
  return out;
}

/** Whether a blood bank may be shown to the public and take reservations. */
function isPublicBloodBank(bank) {
  return !!bank && !!bank.organizationId && bank.isVerified === true && bank.isSuspended !== true;
}

const LEGACY_MESSAGE =
  "This blood bank was listed with the old form. It must register again under Other Services and pass the blood bank review before it can be shown or take reservations.";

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

  // First publication: if the applicant chose their old listing, that record becomes the
  // verified listing of the main branch, so its history, reviews and stock carry over.
  const Model = listingModelFor(org.type);
  if (LISTING_MODELS[org.type] && org.status === "verified" && app.legacyListingId && !(await Model.exists({ branchId: main._id }))) {
    await Model.findOneAndUpdate(
      { _id: app.legacyListingId, ...(await legacyOwnerFilter(org.type, app.applicantId)), organizationId: null },
      // A hospital listing's email was its owner key; the hospital's team runs it now.
      { $set: { organizationId: org._id, branchId: main._id, ...(org.type === "hospital" ? { email: "" } : {}) } },
    );
  }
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
  if (ambulance) {
    // The ambulance listing keeps its older required clock fields; they follow the hours.
    const at = (m) => new Date(Date.UTC(2000, 0, 1, Math.floor(m / 60), m % 60));
    details.startTime = at(branch.open24h || branch.openMinutes == null ? 0 : branch.openMinutes);
    details.endTime = at(branch.open24h || branch.closeMinutes == null ? 1439 : branch.closeMinutes);
  }
  const saved = await Model.findOneAndUpdate(
    { branchId: branch._id },
    {
      $set: { ...details, ...visibility, organizationId: org._id },
      $setOnInsert: { user: owner, formType: ambulance ? "ambulance" : hospital ? "Hospital" : "bloodbank" },
    },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  ).lean();
  if (clearCaches) clearDirectoryCaches();
  return saved;
}

// The hospital listing's sector, from the legal form (the older form asked for it).
function hospitalSector(org) {
  if (org.legalForm === "government") return "Government";
  if (["trust", "society", "not_for_profit_company"].includes(org.legalForm)) return "Trust / Charitable";
  return "Private";
}

/**
 * A hospital listing as shown to the public. Listings of verified hospitals take patient
 * requests in the app (`bookable`) and never show the owner account or contact email;
 * older listings stay as call-or-visit entries.
 */
function publicHospital(doc) {
  if (!doc) return doc;
  const out = { ...doc };
  for (const k of ["suspendReason", "isSuspended", "__v"]) delete out[k];
  if (out.organizationId) {
    delete out.user;
    delete out.email;
  }
  out.bookable = !!doc.organizationId;
  return out;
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

/**
 * Closes pending reservations at legacy listings: they can't be confirmed by an
 * unverified blood bank, so requesters are told to choose a verified one instead.
 * Safe to run repeatedly; runs with the daily licence job.
 */
async function closeLegacyReservations({ now = Date.now(), limit = 500 } = {}) {
  const Reservation = require("../../models/reservationModel");
  const notify = require("../../controllers/notificationController").createNotification;
  const pending = await Reservation.find({ status: "pending" }).select("bankId").limit(5000).lean();
  if (!pending.length) return { closed: 0 };
  const bankIds = [...new Set(pending.map((r) => String(r.bankId)))];
  const legacy = await BloodBank.find({ _id: { $in: bankIds }, organizationId: null }).select("_id user name").lean();
  if (!legacy.length) return { closed: 0 };
  const list = await Reservation.find({ status: "pending", bankId: { $in: legacy.map((b) => b._id) } }).limit(limit).lean();
  let closed = 0;
  const owners = new Map();
  for (const r of list) {
    const done = await Reservation.findOneAndUpdate(
      { _id: r._id, status: "pending" },
      { $set: { status: "cancelled", closedReason: "bank_reverification", respondedAt: new Date(now) } },
    );
    if (!done) continue;
    closed += 1;
    try {
      await notify({
        userId: r.userId,
        title: "Reservation closed",
        message: `${r.bankName} is being re-verified and can't confirm reservations right now. Please choose a verified blood bank in Find Services.`,
        link: "/directories",
        category: "status",
      });
    } catch (_) { /* best effort */ }
    const bank = legacy.find((b) => String(b._id) === String(r.bankId));
    if (bank) owners.set(String(bank.user), bank.name);
  }
  for (const [userId, name] of owners) {
    try {
      await notify({
        userId,
        title: "Pending reservations closed",
        message: `Pending reservations at ${name} were closed because the listing must be registered again under Other Services.`,
        link: "/organization",
        critical: true,
      });
    } catch (_) { /* best effort */ }
  }
  return { closed };
}

module.exports = {
  listingModelFor,
  legacyOwnerFilter,
  publicAmbulance,
  publicHospital,
  publicBloodBank,
  PRIVATE_LISTING_FIELDS,
  closeLegacyReservations,
  PUBLIC_BLOOD_BANK_FILTER,
  LEGACY_MESSAGE,
  isLegacyBloodBank,
  isPublicBloodBank,
  syncListing,
  syncBranch,
  syncOrganization,
  hiddenReason,
  clearDirectoryCaches,
};
