// Admin review settings (feature F2: Blood Bank admin review and verification).

// The checks a reviewer records. `appliesTo(app)` decides whether a check is required for
// an application; approval needs every applicable check passed.
const CHECKS = Object.freeze({
  licence_details: {
    label: "Licence details",
    help: "Number, issuing authority and dates on the form match the licence document.",
    appliesTo: () => true,
  },
  licence_document: {
    label: "Licence document",
    help: "The uploaded licence is legible, unaltered and issued to this organization and branch.",
    appliesTo: () => true,
  },
  licence_pbta: {
    label: "Licence valid with the licensing authority",
    help: "The licence was confirmed as valid and current in the licensing authority's records.",
    appliesTo: () => true,
    needsMethod: true,
  },
  legal_registration: {
    label: "Legal registration",
    help: "Registration number, authority and certificate (or government notification) match the organization.",
    appliesTo: () => true,
  },
  representative_identity: {
    label: "Representative identity",
    help: "Name and CNIC number on the form match both sides of the CNIC.",
    appliesTo: () => true,
  },
  authorization: {
    label: "Authorization to apply",
    help: "The authorization letter is signed by the owner or the board and names this representative.",
    appliesTo: (app) => !!(app.representative && app.representative.isOwner === false),
  },
  responsible_doctor: {
    label: "Responsible doctor",
    help: "The PMDC number was looked up by hand on the PMDC website and belongs to this doctor.",
    appliesTo: (app) => app.type === "bloodbank",
  },
  location: {
    label: "Location",
    help: "The map pin and the address are the place on the licence. Confirm it on the video call.",
    appliesTo: (app) => app.type === "bloodbank",
  },
});

// The checks of a blood bank as people see them: one line for each thing that is proven.
// The video call is a line of its own.
const BLOOD_BANK_CHECKS = Object.freeze([
  { key: "licence", label: "PBTA licence", checks: ["licence_details", "licence_document", "licence_pbta"] },
  { key: "registration", label: "Legal registration", checks: ["legal_registration"] },
  { key: "doctor", label: "Responsible doctor", checks: ["responsible_doctor"] },
  { key: "representative", label: "Representative", checks: ["representative_identity", "authorization"] },
  { key: "location", label: "Location", checks: ["location"] },
]);

/** How many of those lines are complete: what a blood bank sees of the review. */
function bloodBankProgress(app) {
  const recorded = (app.review && app.review.checks) || {};
  const done = ({ checks }) => checks.filter((k) => CHECKS[k].appliesTo(app)).every((k) => recorded[k] && recorded[k].result === "passed");
  return { passed: BLOOD_BANK_CHECKS.filter(done).length, total: BLOOD_BANK_CHECKS.length };
}

// How the PBTA record was checked (PBTA has no public API).
// How the licensing authority's record was checked (neither PBTA nor Rescue 1122 has a
// public API). Kept under the old name; it lists every authority's methods.
const METHODS_BY_AUTHORITY = Object.freeze({
  PBTA: Object.freeze(["pbta_website", "pbta_phone", "pbta_letter", "pbta_office_visit"]),
  PES: Object.freeze(["pes_phone", "pes_letter", "pes_office_visit"]),
  // Punjab Healthcare Commission: its HCE portal (os.phc.org.pk/verify.aspx) shows regular
  // licences by number; conditional licences are confirmed by phone or letter.
  PHC: Object.freeze(["phc_portal", "phc_phone", "phc_letter", "phc_office_visit"]),
});
const PBTA_METHODS = Object.freeze(Object.values(METHODS_BY_AUTHORITY).flat());
const AUTHORITY_OF_TYPE = Object.freeze({ bloodbank: "PBTA", ambulance: "PES", hospital: "PHC" });
/** Methods that fit the licensing authority of an organization type. */
function methodsFor(type) {
  return METHODS_BY_AUTHORITY[AUTHORITY_OF_TYPE[type]] || [];
}

const VIDEO_METHODS = Object.freeze(["google_meet", "whatsapp_video", "zoom", "microsoft_teams", "other"]);
const VIDEO_OUTCOMES = Object.freeze(["passed", "failed", "no_show"]);
const VIDEO_CONFIRMATIONS = Object.freeze(["originalCnic", "originalLicence", "identityMatched", "atBranch"]);

const REJECTION_REASONS = Object.freeze({
  licence_invalid: "The licence could not be verified.",
  licence_expired: "The licence has expired.",
  registration_invalid: "The organization's legal registration could not be verified.",
  identity_mismatch: "The representative's identity could not be confirmed.",
  not_authorized: "The representative is not authorized to apply for this organization.",
  video_failed: "The video verification was not successful.",
  duplicate: "This organization or branch is already registered.",
  false_information: "Some information provided was not accurate.",
  other: "Another reason, explained in the note.",
});

// What the second admin confirms before a new blood bank goes live. Not a second full review.
const SECOND_CHECKS = Object.freeze({
  licence: "The licence matches the form and was confirmed with the authority",
  video: "The video call confirmed the person and the original licence",
  location: "The address and map pin are the place on the licence",
});

// Items a reviewer can send back for correction, by wizard section.
const CORRECTABLE = Object.freeze({
  organization: ["legalName", "tradingName", "legalForm", "registrationNumber", "registrationAuthority"],
  branch: ["name", "phone", "province", "city", "fullAddress", "location", "hours", "operatingDays"],
  representative: ["fullName", "designation", "cnic", "isOwner"],
  licence: ["number", "issueDate", "expiryDate", "kind"],
  // Only on the blood bank form.
  services: ["components", "facilities", "parentHospital", "email", "website", "secondPhone"],
  doctor: ["fullName", "pmdcNumber"],
  documents: ["licence", "legal_registration", "cnic_front", "cnic_back", "authorization_letter"],
});

// A corrected item makes the checks that depend on it unchecked again.
function checksAffectedBy({ section, field }) {
  if (section === "organization") return ["legal_registration"];
  if (section === "licence") return ["licence_details", "licence_document", "licence_pbta"];
  if (section === "doctor") return ["responsible_doctor"];
  if (section === "branch") return ["province", "city", "fullAddress", "location"].includes(field) ? ["location"] : [];
  if (section === "representative") {
    return field === "fullName" || field === "cnic" ? ["representative_identity", "authorization"] : ["authorization"];
  }
  if (section === "documents") {
    if (field === "licence") return ["licence_details", "licence_document", "licence_pbta"];
    if (field === "legal_registration") return ["legal_registration"];
    if (field === "cnic_front" || field === "cnic_back") return ["representative_identity"];
    if (field === "authorization_letter") return ["authorization"];
  }
  return [];
}

// Fields of a saved section that a correction item unlocks ("hours" covers the three time fields).
function fieldsUnlockedBy(section, field) {
  if (section === "branch" && field === "hours") return ["open24h", "openMinutes", "closeMinutes"];
  if (section === "doctor") return ["fullName", "pmdcNumber"]; // one is not enough without the other
  if (section === "services" && field === "parentHospital") return ["hospitalBased", "parentHospital"];
  return [field];
}

// A verified organization's owner is warned this many days before its licence expires.
const LICENCE_WARNING_DAYS = 30;

// Applicant-facing labels.
const LABELS = Object.freeze({
  pbta_website: "PBTA website",
  pbta_phone: "Phone call to PBTA",
  pbta_letter: "Letter from PBTA",
  pbta_office_visit: "PBTA office visit",
  pes_phone: "Phone call to Rescue 1122",
  pes_letter: "Letter from Rescue 1122",
  pes_office_visit: "Rescue 1122 office visit",
  phc_portal: "PHC licence check on its HCE portal",
  phc_phone: "Phone call to the Punjab Healthcare Commission",
  phc_letter: "Letter from the Punjab Healthcare Commission",
  phc_office_visit: "Punjab Healthcare Commission office visit",
  google_meet: "Google Meet",
  whatsapp_video: "WhatsApp video call",
  zoom: "Zoom",
  microsoft_teams: "Microsoft Teams",
  other: "Video call",
});

function publicReviewConfig() {
  return {
    checks: Object.entries(CHECKS).map(([key, c]) => ({ key, label: c.label, help: c.help, needsMethod: !!c.needsMethod })),
    pbtaMethods: PBTA_METHODS.map((key) => ({ key, label: LABELS[key] })),
    methodsByAuthority: Object.fromEntries(Object.entries(METHODS_BY_AUTHORITY).map(([a, keys]) => [a, keys.map((key) => ({ key, label: LABELS[key] }))])),
    videoMethods: VIDEO_METHODS.map((key) => ({ key, label: LABELS[key] })),
    videoConfirmations: [
      { key: "originalCnic", label: "Showed the original CNIC" },
      { key: "originalLicence", label: "Showed the original licence" },
      { key: "identityMatched", label: "Person matches the CNIC photo" },
      { key: "atBranch", label: "Call taken at the branch" },
    ],
    rejectionReasons: Object.entries(REJECTION_REASONS).map(([key, label]) => ({ key, label })),
    correctable: CORRECTABLE,
    bloodBankChecks: BLOOD_BANK_CHECKS,
    secondChecks: Object.entries(SECOND_CHECKS).map(([key, label]) => ({ key, label })),
    bloodBank: require("../bloodBank/registration").publicOptions(),
  };
}

module.exports = {
  CHECKS,
  PBTA_METHODS,
  METHODS_BY_AUTHORITY,
  methodsFor,
  VIDEO_METHODS,
  VIDEO_OUTCOMES,
  VIDEO_CONFIRMATIONS,
  REJECTION_REASONS,
  CORRECTABLE,
  SECOND_CHECKS,
  bloodBankProgress,
  LICENCE_WARNING_DAYS,
  LABELS,
  checksAffectedBy,
  fieldsUnlockedBy,
  publicReviewConfig,
};
