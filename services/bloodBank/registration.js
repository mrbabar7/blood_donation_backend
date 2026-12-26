// What a blood bank tells us when it registers, on top of what every organization gives
// (services/organizations/validation.js). Pure functions, no database.
//
// Only the components are required: people search by them. The rest is optional, because we
// found no confirmed rule that asks for it. In particular the responsible doctor and the
// kind of licence are recorded when the bank gives them, and never demanded. The Punjab
// Blood Transfusion Authority still has to confirm what must be asked.
const { COMPONENTS } = require("../../models/bloodBatchModel");
const { validatePhone } = require("../../utils/phone");

const COMPONENT_LABELS = Object.freeze({ whole_blood: "Whole blood", red_cells: "Red cells", platelets: "Platelets", plasma: "Plasma", cryo: "Cryoprecipitate" });
// Practical facts for a visitor. The bank states them; they are not a medical claim we checked.
const FACILITIES = Object.freeze({
  donation_on_site: "Accepts donors on site",
  platelet_donation: "Accepts platelet donors",
  waiting_area: "Waiting area",
  women_area: "Separate area for women",
  wheelchair_access: "Wheelchair access",
  parking: "Parking",
});
const LICENCE_KINDS = Object.freeze({ regular: "Regular", provisional: "Provisional" });

const text = (x) => (typeof x === "string" ? x.trim().replace(/\s+/g, " ") : "");
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function pickList(body, key, allowed, errors, out, message) {
  if (!(key in body)) return;
  const list = Array.isArray(body[key]) ? body[key] : null;
  if (!list || list.some((x) => !allowed.includes(x))) errors[key] = message;
  else out[key] = allowed.filter((x) => list.includes(x));
}

function words(body, key, { max, min = 2, label, pattern = null, message = "" }, errors, out) {
  if (!(key in body)) return;
  const s = text(body[key]);
  if (s && (s.length < min || s.length > max)) errors[key] = `${label} must be ${min} to ${max} characters.`;
  else if (s && pattern && !pattern.test(s)) errors[key] = message;
  else out[key] = s;
}

const done = (errors, value) => ({ errors, value, ok: Object.keys(errors).length === 0 });

/** What the branch offers and how to reach it. A draft may be incomplete. */
function validateServices(body) {
  const b = body || {};
  const errors = {};
  const out = {};
  pickList(b, "components", COMPONENTS, errors, out, "Choose components from the list.");
  pickList(b, "facilities", Object.keys(FACILITIES), errors, out, "Choose facilities from the list.");
  if ("hospitalBased" in b) {
    if (b.hospitalBased !== null && typeof b.hospitalBased !== "boolean") errors.hospitalBased = "Say whether the blood bank is part of a hospital.";
    else out.hospitalBased = b.hospitalBased;
  }
  words(b, "parentHospital", { max: 150, label: "Hospital name" }, errors, out);
  words(b, "email", { min: 5, max: 120, label: "Email", pattern: EMAIL, message: "Enter a valid email address." }, errors, out);
  if (out.email) out.email = out.email.toLowerCase();
  words(b, "website", { min: 4, max: 200, label: "Website" }, errors, out);
  if (out.website) {
    // Shown as a link, so only a plain web address is kept.
    const full = /^https?:\/\//i.test(out.website) ? out.website : `https://${out.website}`;
    let url = null;
    try { url = new URL(full); } catch (_) { /* not an address */ }
    if (!url || !url.hostname.includes(".") || url.username || url.password) errors.website = "Enter a web address, for example www.example.pk.";
    else out.website = url.href;
  }
  if ("secondPhone" in b) {
    if (!text(b.secondPhone)) out.secondPhone = "";
    else {
      const p = validatePhone(b.secondPhone);
      if (p.error) errors.secondPhone = p.error;
      else out.secondPhone = p.value;
    }
  }
  if (out.hospitalBased === false) out.parentHospital = "";
  for (const k of Object.keys(errors)) delete out[k];
  return done(errors, out);
}

/** The doctor responsible for the blood bank, when the bank names one. */
function validateDoctor(body) {
  const b = body || {};
  const errors = {};
  const out = {};
  words(b, "fullName", { min: 3, max: 100, label: "Doctor's name" }, errors, out);
  // No fixed format: we have no confirmed rule for how PMDC numbers look.
  words(b, "pmdcNumber", { max: 30, label: "PMDC number", pattern: /^[A-Za-z0-9][A-Za-z0-9 /\-]*$/, message: "Use letters, numbers, spaces, / and - only." }, errors, out);
  return done(errors, out);
}

function validateLicenceKind(body) {
  const kind = body && body.kind;
  if (!body || !("kind" in body)) return done({}, {});
  if (!kind) return done({}, { kind: "" });
  return LICENCE_KINDS[kind] ? done({}, { kind }) : done({ kind: "Choose the kind of licence from the list." }, {});
}

/** What is still missing, in the same form as validation.missingItems. */
function missingServices(services, doctor = {}) {
  const s = services || {};
  const d = doctor || {};
  const items = [];
  if (!(s.components || []).length) items.push({ section: "services", field: "components", message: "Blood components you offer" });
  if (s.hospitalBased && !s.parentHospital) items.push({ section: "services", field: "parentHospital", message: "Name of the hospital" });
  if (!!d.fullName !== !!d.pmdcNumber) items.push(d.fullName ? { section: "doctor", field: "pmdcNumber", message: "The doctor's PMDC number" } : { section: "doctor", field: "fullName", message: "The doctor's name" });
  return items;
}

const list = (labels) => Object.entries(labels).map(([key, label]) => ({ key, label }));
const publicOptions = () => ({ components: list(COMPONENT_LABELS), facilities: list(FACILITIES), licenceKinds: list(LICENCE_KINDS) });

module.exports = { COMPONENT_LABELS, FACILITIES, LICENCE_KINDS, validateServices, validateDoctor, validateLicenceKind, missingServices, publicOptions };
