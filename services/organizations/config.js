// Organization platform settings (feature F1: Blood Bank registration application).
//
// Everything that differs by province or by organization type lives here, so a new
// province or type is a configuration change, not a code change:
//   - which provinces accept applications now (Punjab first, confirmed by the owner);
//   - which authority licenses each organization type in each province;
//   - which organization types are open for registration (Blood Bank first).
// Only add a licensing authority here once it has been confirmed for that province.

const ORGANIZATION_TYPES = Object.freeze(["bloodbank", "ambulance", "hospital"]);

// Types that accept new applications today.
const OPEN_TYPES = Object.freeze(["bloodbank", "ambulance", "hospital"]);

// Pakistan's provinces and territories, so addresses are always one of these spellings.
const PROVINCES = Object.freeze([
  "Punjab",
  "Sindh",
  "Khyber Pakhtunkhwa",
  "Balochistan",
  "Islamabad Capital Territory",
  "Gilgit-Baltistan",
  "Azad Jammu and Kashmir",
]);

// Provinces where registration is open. Others answer "not yet available in your province".
const ENABLED_PROVINCES = Object.freeze(["Punjab"]);

// Licensing authority per province and organization type.
const LICENSING_AUTHORITIES = Object.freeze({
  Punjab: Object.freeze({
    bloodbank: Object.freeze({ code: "PBTA", name: "Punjab Blood Transfusion Authority" }),
    // Ambulances in Punjab are registered with the Punjab Emergency Service (Rescue 1122)
    // under the Punjab Emergency Service Act. The operator's registration is the licence
    // here; each vehicle is also verified on its own (services/organizations/fleet.js).
    ambulance: Object.freeze({ code: "PES", name: "Punjab Emergency Service (Rescue 1122)" }),
    // Every healthcare establishment in Punjab, public or private, must hold a licence from
    // the Punjab Healthcare Commission (Punjab Healthcare Commission Act 2010). Each branch
    // is a separate establishment with its own licence.
    hospital: Object.freeze({ code: "PHC", name: "Punjab Healthcare Commission" }),
  }),
});

// Legal forms an organization can take in Pakistan. "registrationRequired: false" is for
// government bodies, which are created by notification rather than registered.
const LEGAL_FORMS = Object.freeze([
  { key: "sole_proprietorship", label: "Sole proprietorship", registrationRequired: true },
  { key: "partnership", label: "Partnership firm", registrationRequired: true },
  { key: "private_company", label: "Private limited company", registrationRequired: true },
  { key: "public_company", label: "Public company", registrationRequired: true },
  { key: "not_for_profit_company", label: "Not-for-profit company (Section 42)", registrationRequired: true },
  { key: "trust", label: "Trust", registrationRequired: true },
  { key: "society", label: "Society", registrationRequired: true },
  { key: "government", label: "Government or public-sector body", registrationRequired: false },
]);

// Documents an application carries. `requiredWhen` decides per application.
const DOCUMENT_KINDS = Object.freeze({
  licence: { label: "Licence", requiredWhen: () => true },
  legal_registration: { label: "Proof of legal registration", requiredWhen: () => true },
  cnic_front: { label: "Representative's CNIC (front)", requiredWhen: () => true },
  cnic_back: { label: "Representative's CNIC (back)", requiredWhen: () => true },
  authorization_letter: {
    label: "Authorization letter",
    requiredWhen: (app) => !!(app.representative && app.representative.isOwner === false),
  },
});

// A person may have this many open (draft or submitted) applications at once.
const MAX_OPEN_APPLICATIONS = 3;

function isProvinceEnabled(province) {
  return ENABLED_PROVINCES.includes(province);
}

function licensingAuthorityFor(province, type) {
  const p = LICENSING_AUTHORITIES[province];
  return (p && p[type]) || null;
}

function publicConfig() {
  return {
    openTypes: [...OPEN_TYPES],
    provinces: PROVINCES.map((name) => ({ name, enabled: isProvinceEnabled(name) })),
    licensingAuthorities: LICENSING_AUTHORITIES,
    legalForms: LEGAL_FORMS.map((f) => ({ ...f })),
    documentKinds: Object.keys(DOCUMENT_KINDS),
    maxOpenApplications: MAX_OPEN_APPLICATIONS,
    // The blood bank registration form and its choices, once the new Blood Bank is on.
    bloodBank: require("../bloodBank/switch").isOn() ? { form: 2, ...require("../bloodBank/registration").publicOptions() } : null,
  };
}

module.exports = {
  ORGANIZATION_TYPES,
  OPEN_TYPES,
  PROVINCES,
  ENABLED_PROVINCES,
  LICENSING_AUTHORITIES,
  LEGAL_FORMS,
  DOCUMENT_KINDS,
  MAX_OPEN_APPLICATIONS,
  isProvinceEnabled,
  licensingAuthorityFor,
  publicConfig,
};
