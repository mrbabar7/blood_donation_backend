// Validation for organization applications (feature F1). Pure functions only (no DB,
// no Express), so every rule is unit-tested in tests/organizationValidation.test.js.
//
// Drafts: a section may be saved incomplete. Any field that IS filled must be valid,
// so a draft never stores a value that could not be submitted.
// Submission: every required field and document must be present and valid.
const {
  PROVINCES,
  LEGAL_FORMS,
  DOCUMENT_KINDS,
  isProvinceEnabled,
  licensingAuthorityFor,
} = require("./config");
const { validatePhone } = require("../../utils/directoryValidation");

const DAYS = Object.freeze(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
const PKT_OFFSET_MS = 5 * 60 * 60 * 1000; // Pakistan Standard Time, UTC+5, no daylight saving

// Rough bounding box of Pakistan, to catch a pin dropped in the wrong country.
const PK_BOUNDS = Object.freeze({ minLat: 23.5, maxLat: 37.5, minLng: 60.5, maxLng: 78.0 });

const str = (v) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "");
const isBlank = (v) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");

/** Uppercase, letters and digits only: "pbta/ lhr-0042" and "PBTA-LHR-0042" are the same licence. */
function normalizeKey(v) {
  return str(v).toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Today's date in Pakistan as "YYYY-MM-DD". */
function pktToday(now = Date.now()) {
  return new Date(now + PKT_OFFSET_MS).toISOString().slice(0, 10);
}

/** "YYYY-MM-DD" that is a real calendar date, or null. */
function parseDay(v) {
  const s = str(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null;
  return s;
}

/** CNIC as 13 digits, accepting "35202-1234567-1" or "3520212345671". */
function normalizeCnic(v) {
  const s = str(v);
  if (!/^\d{5}-?\d{7}-?\d$/.test(s)) return null;
  return s.replace(/-/g, "");
}

function formatCnic(digits) {
  return digits && digits.length === 13 ? `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}` : "";
}

function textField(errors, out, b, key, { min, max, label, pattern, patternMessage }) {
  if (!(key in b)) return;
  const v = str(b[key]);
  if (!v) { out[key] = ""; return; }
  if (v.length < min || v.length > max) errors[key] = `${label} must be ${min} to ${max} characters.`;
  else if (pattern && !pattern.test(v)) errors[key] = patternMessage;
  else out[key] = v;
}

const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ./\-]*$/;
const REF_MESSAGE = "Use letters, numbers, spaces and . / - only.";

function legalFormOf(key) {
  return LEGAL_FORMS.find((f) => f.key === key) || null;
}

// ---- sections -------------------------------------------------------------------

function validateOrganization(body = {}) {
  const b = body || {};
  const errors = {};
  const out = {};
  textField(errors, out, b, "legalName", { min: 2, max: 150, label: "Legal name" });
  textField(errors, out, b, "tradingName", { min: 2, max: 150, label: "Trading name" });
  if ("legalForm" in b) {
    if (isBlank(b.legalForm)) out.legalForm = "";
    else if (!legalFormOf(b.legalForm)) errors.legalForm = "Choose a legal form from the list.";
    else out.legalForm = b.legalForm;
  }
  textField(errors, out, b, "registrationNumber", { min: 2, max: 60, label: "Registration number", pattern: REF_PATTERN, patternMessage: REF_MESSAGE });
  textField(errors, out, b, "registrationAuthority", { min: 2, max: 120, label: "Registering authority" });
  return { errors, value: out, ok: Object.keys(errors).length === 0 };
}

function validateBranch(body = {}) {
  const b = body || {};
  const errors = {};
  const out = {};
  textField(errors, out, b, "name", { min: 2, max: 120, label: "Branch name" });
  if ("phone" in b) {
    if (isBlank(b.phone)) out.phone = "";
    else {
      const r = validatePhone(b.phone);
      if (r.error) errors.phone = r.error;
      else out.phone = r.value;
    }
  }
  if ("province" in b) {
    const p = str(b.province);
    if (!p) out.province = "";
    else if (!PROVINCES.includes(p)) errors.province = "Choose a province from the list.";
    else if (!isProvinceEnabled(p)) errors.province = `Registration isn't available in ${p} yet. It is open in Punjab for now.`;
    else out.province = p;
  }
  textField(errors, out, b, "city", { min: 2, max: 80, label: "City" });
  textField(errors, out, b, "fullAddress", { min: 5, max: 300, label: "Address" });
  if ("location" in b) {
    const l = b.location;
    if (l === null) out.location = null;
    else {
      const lat = Number(l && l.latitude);
      const lng = Number(l && l.longitude);
      const inPk = Number.isFinite(lat) && Number.isFinite(lng) &&
        lat >= PK_BOUNDS.minLat && lat <= PK_BOUNDS.maxLat && lng >= PK_BOUNDS.minLng && lng <= PK_BOUNDS.maxLng;
      if (!inPk) errors.location = "Place the map pin on the branch's location in Pakistan.";
      else out.location = { latitude: lat, longitude: lng };
    }
  }
  if ("open24h" in b) out.open24h = b.open24h === true;
  for (const k of ["openMinutes", "closeMinutes"]) {
    if (!(k in b)) continue;
    if (b[k] === null || b[k] === "") { out[k] = null; continue; }
    const n = Number(b[k]);
    if (!Number.isInteger(n) || n < 0 || n > 1439) errors[k] = "Choose a valid time.";
    else out[k] = n;
  }
  if ("operatingDays" in b) {
    const list = Array.isArray(b.operatingDays) ? b.operatingDays : [];
    if (list.some((d) => !DAYS.includes(d))) errors.operatingDays = "Choose days from Monday to Sunday.";
    else out.operatingDays = DAYS.filter((d) => list.includes(d));
  }
  return { errors, value: out, ok: Object.keys(errors).length === 0 };
}

function validateRepresentative(body = {}) {
  const b = body || {};
  const errors = {};
  const out = {};
  textField(errors, out, b, "fullName", { min: 3, max: 100, label: "Full name" });
  textField(errors, out, b, "designation", { min: 2, max: 80, label: "Designation" });
  if ("cnic" in b) {
    if (isBlank(b.cnic)) out.cnic = "";
    else {
      const c = normalizeCnic(b.cnic);
      if (!c) errors.cnic = "Enter the 13-digit CNIC number, for example 35202-1234567-1.";
      else out.cnic = c;
    }
  }
  if ("isOwner" in b) {
    if (b.isOwner === null) out.isOwner = null;
    else if (typeof b.isOwner !== "boolean") errors.isOwner = "Say whether you are the owner.";
    else out.isOwner = b.isOwner;
  }
  return { errors, value: out, ok: Object.keys(errors).length === 0 };
}

/**
 * Licence section. The issuing authority is not typed by the applicant: it follows
 * from the branch's province and the organization type (config.js). If the app sends
 * an authority code it must match.
 */
function validateLicence(body = {}, { province, type, now = Date.now() } = {}) {
  const b = body || {};
  const errors = {};
  const out = {};
  textField(errors, out, b, "number", { min: 3, max: 40, label: "Licence number", pattern: REF_PATTERN, patternMessage: REF_MESSAGE });
  for (const k of ["issueDate", "expiryDate"]) {
    if (!(k in b)) continue;
    if (isBlank(b[k])) { out[k] = ""; continue; }
    const d = parseDay(b[k]);
    if (!d) errors[k] = "Enter a valid date.";
    else out[k] = d;
  }
  const authority = province && type ? licensingAuthorityFor(province, type) : null;
  if ("authorityCode" in b && !isBlank(b.authorityCode) && authority && b.authorityCode !== authority.code) {
    errors.authorityCode = `The licence must be issued by the ${authority.name}.`;
  }
  const today = pktToday(now);
  if (out.issueDate && out.issueDate > today) errors.issueDate = "The issue date can't be in the future.";
  if (out.expiryDate && out.expiryDate <= today) errors.expiryDate = "This licence has expired. Renew it before applying.";
  if (out.issueDate && out.expiryDate && out.expiryDate <= out.issueDate) errors.expiryDate = "The expiry date must be after the issue date.";
  return { errors, value: out, ok: Object.keys(errors).length === 0 };
}

// ---- completeness ---------------------------------------------------------------

const has = (v) => !isBlank(v);

/**
 * Everything still missing before the application can be submitted, as
 * { section, field, message } items in wizard order. An empty list means ready.
 * `documents` is the list of the application's current documents ({ kind }).
 */
function missingItems(app, documents = [], { now = Date.now() } = {}) {
  const items = [];
  const add = (section, field, message) => items.push({ section, field, message });
  const o = app.organization || {};
  const br = app.branch || {};
  const r = app.representative || {};
  const l = app.licence || {};

  if (!has(o.legalName)) add("organization", "legalName", "Legal name");
  if (!has(o.legalForm)) add("organization", "legalForm", "Legal form");
  const form = legalFormOf(o.legalForm);
  if (!form || form.registrationRequired) {
    if (!has(o.registrationNumber)) add("organization", "registrationNumber", "Registration number");
    if (!has(o.registrationAuthority)) add("organization", "registrationAuthority", "Registering authority");
  }

  if (!has(br.name)) add("branch", "name", "Branch name");
  if (!has(br.phone)) add("branch", "phone", "Branch phone number");
  if (!has(br.province)) add("branch", "province", "Province");
  if (!has(br.city)) add("branch", "city", "City");
  if (!has(br.fullAddress)) add("branch", "fullAddress", "Address");
  if (!br.location) add("branch", "location", "Map pin");
  if (!(br.operatingDays && br.operatingDays.length)) add("branch", "operatingDays", "Opening days");
  if (!br.open24h && (br.openMinutes == null || br.closeMinutes == null)) add("branch", "hours", "Opening hours");
  else if (!br.open24h && br.openMinutes === br.closeMinutes) add("branch", "hours", "Opening and closing times must differ");

  if (!has(r.fullName)) add("representative", "fullName", "Your full name");
  if (!has(r.designation)) add("representative", "designation", "Your designation");
  if (!has(r.cnic)) add("representative", "cnic", "Your CNIC number");
  if (typeof r.isOwner !== "boolean") add("representative", "isOwner", "Whether you are the owner");

  if (!has(l.number)) add("licence", "number", "Licence number");
  if (!has(l.issueDate)) add("licence", "issueDate", "Licence issue date");
  if (!has(l.expiryDate)) add("licence", "expiryDate", "Licence expiry date");
  else if (l.expiryDate <= pktToday(now)) add("licence", "expiryDate", "The licence has expired");

  const kinds = new Set(documents.map((d) => d.kind));
  for (const [kind, def] of Object.entries(DOCUMENT_KINDS)) {
    if (def.requiredWhen(app) && !kinds.has(kind)) add("documents", kind, def.label);
  }
  return items;
}

module.exports = {
  DAYS,
  PK_BOUNDS,
  normalizeKey,
  normalizeCnic,
  formatCnic,
  parseDay,
  pktToday,
  legalFormOf,
  validateOrganization,
  validateBranch,
  validateRepresentative,
  validateLicence,
  missingItems,
};
