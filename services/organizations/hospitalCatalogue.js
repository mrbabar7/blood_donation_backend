// The hospital catalogue: departments, the services a department can offer, and bed
// types. Keys are stable (the app translates them); labels are the English names used in
// notifications, the admin dashboard and the public listing's categories.
//
// Each service has a `mode`, which decides what a patient request asks for:
//   appointment  a visit on a preferred day (consultations, scans, tests, sessions)
//   bed          a bed of a given type (admission, ICU, NICU, ventilator)
//   enquiry      a question the hospital answers (fees, availability, preparation)
// Emergencies are never requested in the app: the app says to call 1122 or go to the
// emergency department, and shows the hospital's phone.

const DEPARTMENTS = Object.freeze({
  emergency: "Emergency",
  general_medicine: "General medicine",
  general_surgery: "General surgery",
  cardiology: "Cardiology",
  gynaecology: "Gynaecology and obstetrics",
  paediatrics: "Paediatrics",
  orthopaedics: "Orthopaedics",
  neurology: "Neurology",
  nephrology: "Nephrology and dialysis",
  oncology: "Oncology",
  ent: "ENT",
  ophthalmology: "Eye",
  dermatology: "Skin",
  psychiatry: "Psychiatry",
  dental: "Dental",
  radiology: "Radiology",
  laboratory: "Laboratory",
  icu: "Intensive care",
  nicu: "Newborn intensive care",
  physiotherapy: "Physiotherapy",
  blood_transfusion: "Blood transfusion",
  other: "Other",
});

const SERVICES = Object.freeze({
  opd_consultation: { label: "Outpatient consultation", mode: "appointment" },
  specialist_consultation: { label: "Specialist consultation", mode: "appointment" },
  follow_up: { label: "Follow-up visit", mode: "appointment" },
  admission: { label: "Admission (general bed)", mode: "bed", bed: "general" },
  icu_bed: { label: "ICU bed", mode: "bed", bed: "icu" },
  ccu_bed: { label: "Cardiac care bed", mode: "bed", bed: "ccu" },
  nicu_bed: { label: "NICU bed", mode: "bed", bed: "nicu" },
  isolation_bed: { label: "Isolation bed", mode: "bed", bed: "isolation" },
  ventilator: { label: "Ventilator", mode: "bed", bed: "ventilator" },
  dialysis_session: { label: "Dialysis session", mode: "appointment" },
  xray: { label: "X-ray", mode: "appointment" },
  ultrasound: { label: "Ultrasound", mode: "appointment" },
  ct_scan: { label: "CT scan", mode: "appointment" },
  mri: { label: "MRI", mode: "appointment" },
  ecg: { label: "ECG", mode: "appointment" },
  echo: { label: "Echocardiography", mode: "appointment" },
  lab_tests: { label: "Laboratory tests", mode: "appointment" },
  blood_transfusion: { label: "Blood transfusion", mode: "appointment" },
  antenatal_care: { label: "Antenatal care", mode: "appointment" },
  delivery: { label: "Delivery", mode: "enquiry" },
  surgery_consult: { label: "Surgery consultation", mode: "appointment" },
  chemotherapy: { label: "Chemotherapy session", mode: "appointment" },
  vaccination: { label: "Vaccination", mode: "appointment" },
  physiotherapy_session: { label: "Physiotherapy session", mode: "appointment" },
  dental_treatment: { label: "Dental treatment", mode: "appointment" },
  emergency_care: { label: "Emergency care", mode: "emergency" },
  other: { label: "Other", mode: "appointment" },
});
const MODES = Object.freeze(["appointment", "bed", "enquiry", "emergency"]);

const BEDS = Object.freeze({
  general: "General",
  emergency: "Emergency",
  icu: "ICU",
  ccu: "Cardiac care",
  nicu: "NICU",
  isolation: "Isolation",
  ventilator: "Ventilators",
});

const AVAILABILITY = Object.freeze(["available", "limited", "unavailable"]);
const WINDOWS = Object.freeze(["morning", "afternoon", "evening", "any"]);

const departmentLabel = (d) => (d.key === "other" ? d.name : DEPARTMENTS[d.key] || d.name);
const serviceLabel = (s) => (s.key === "other" ? s.name : (SERVICES[s.key] && SERVICES[s.key].label) || s.name);
const serviceMode = (s) => (s.key === "other" ? s.mode || "appointment" : (SERVICES[s.key] && SERVICES[s.key].mode) || "appointment");
const serviceBed = (s) => (SERVICES[s.key] && SERVICES[s.key].bed) || "";

function publicCatalogue() {
  return {
    departments: Object.entries(DEPARTMENTS).map(([key, label]) => ({ key, label })),
    services: Object.entries(SERVICES).map(([key, s]) => ({ key, label: s.label, mode: s.mode, bed: s.bed || "" })),
    beds: Object.entries(BEDS).map(([key, label]) => ({ key, label })),
    availability: [...AVAILABILITY],
    windows: [...WINDOWS],
  };
}

module.exports = { DEPARTMENTS, SERVICES, MODES, BEDS, AVAILABILITY, WINDOWS, departmentLabel, serviceLabel, serviceMode, serviceBed, publicCatalogue };
