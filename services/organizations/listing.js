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
// Only blood banks are affected; hospitals and ambulances keep their own rules.
const BloodBank = require("../../models/bankModel");
const Organization = require("../../models/organizationModel");
const Branch = require("../../models/organizationBranchModel");
const config = require("./config");
const { invalidate } = require("../../utils/ttlCache");

// Public directory caches (utils/directoryList.js, DirectoryCounts.js), cleared whenever
// a listing's visibility changes so a suspension takes effect at once on this server.
function clearDirectoryCaches() {
  for (const key of ["directory:bloodbanks", "directory:bloodbanks:geo", "directory:counts"]) invalidate(key);
}

/** Mongo filter every public blood bank query uses. */
const PUBLIC_BLOOD_BANK_FILTER = Object.freeze({
  isVerified: true,
  isSuspended: { $ne: true },
  organizationId: { $type: "objectId" },
});

const isLegacyBloodBank = (bank) => !!bank && !bank.organizationId;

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
 * Brings the organization's public listing in line with its status. Creates the listing
 * the first time the organization is verified. Safe to call any number of times.
 */
async function syncListing(app, { now = Date.now() } = {}) {
  if (!app || !app.organizationId) return null;
  const org = await Organization.findById(app.organizationId).lean();
  if (!org) return null;
  const branch = app.branchId
    ? await Branch.findById(app.branchId).lean()
    : await Branch.findOne({ organizationId: org._id, isMain: true }).lean();
  if (!branch) return null;

  const existing = await BloodBank.findOne({ branchId: branch._id }).select("_id").lean();
  const verified = org.status === "verified";
  const suspended = org.status === "suspended";
  if (!existing && !verified) return null;

  const visibility = verified
    ? { isVerified: true, isSuspended: false, suspendReason: "", suspendedAt: null }
    : suspended
      ? {
          isVerified: false,
          isSuspended: true,
          suspendReason: (org.suspension && org.suspension.reason) || "Suspended",
          suspendedAt: (org.suspension && org.suspension.at) || new Date(now),
        }
      : { isVerified: false, isSuspended: false };

  // Details come from what the reviewer verified, so they're refreshed on every sync.
  const legalForm = config.LEGAL_FORMS.find((f) => f.key === org.legalForm);
  const details = {
    name: org.tradingName || org.legalName,
    orgType: legalForm ? legalForm.label : "Blood bank",
    timing: timingOf(branch) || "See opening days",
    phone: branch.phone,
    category: ["Blood bank"],
    operatingDays: branch.operatingDays || [],
    address: [branch.address.fullAddress, branch.address.city, branch.address.province].filter(Boolean).join(", "),
    addressDetails: { province: branch.address.province, city: branch.address.city, fullAddress: branch.address.fullAddress, source: "manual" },
    location: { latitude: branch.location.latitude, longitude: branch.location.longitude },
    open24h: !!branch.open24h,
    openMinutes: branch.open24h ? null : branch.openMinutes,
    closeMinutes: branch.open24h ? null : branch.closeMinutes,
  };

  const saved = await BloodBank.findOneAndUpdate(
    { branchId: branch._id },
    {
      $set: { ...details, ...visibility, organizationId: org._id },
      $setOnInsert: { user: app.applicantId, formType: "bloodbank" },
    },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  ).lean();
  clearDirectoryCaches();
  return saved;
}

module.exports = {
  PUBLIC_BLOOD_BANK_FILTER,
  LEGACY_MESSAGE,
  isLegacyBloodBank,
  isPublicBloodBank,
  syncListing,
  clearDirectoryCaches,
};
