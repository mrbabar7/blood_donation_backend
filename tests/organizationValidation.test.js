// Feature F1: field rules for Blood Bank registration applications (pure functions).
const test = require("node:test");
const assert = require("node:assert/strict");
const v = require("../services/organizations/validation");
const config = require("../services/organizations/config");

// 21 Dec 2026, 10:00 in Pakistan.
const NOW = Date.UTC(2026, 11, 21, 5, 0, 0);

test("Punjab is the only open province; every province is known so more can open later", () => {
  assert.deepEqual(config.ENABLED_PROVINCES, ["Punjab"]);
  assert.ok(config.PROVINCES.includes("Sindh"));
  assert.equal(config.isProvinceEnabled("Punjab"), true);
  assert.equal(config.isProvinceEnabled("Sindh"), false);
  assert.deepEqual(config.licensingAuthorityFor("Punjab", "bloodbank"), { code: "PBTA", name: "Punjab Blood Transfusion Authority" });
  assert.equal(config.licensingAuthorityFor("Sindh", "bloodbank"), null);
  assert.deepEqual(config.OPEN_TYPES, ["bloodbank", "ambulance", "hospital"]);
  assert.equal(config.licensingAuthorityFor("Punjab", "ambulance").code, "PES");
  assert.equal(config.licensingAuthorityFor("Punjab", "hospital").code, "PHC");
  assert.equal(config.licensingAuthorityFor("Sindh", "hospital"), null);
});

test("branch: a province that isn't open yet is refused with a clear message", () => {
  const r = v.validateBranch({ province: "Sindh" });
  assert.equal(r.ok, false);
  assert.match(r.errors.province, /isn't available in Sindh yet/);
  assert.equal(v.validateBranch({ province: "Atlantis" }).ok, false);
  assert.equal(v.validateBranch({ province: "Punjab" }).value.province, "Punjab");
});

test("branch: map pin must be inside Pakistan, times and days must be valid", () => {
  assert.equal(v.validateBranch({ location: { latitude: 31.52, longitude: 74.35 } }).ok, true);
  assert.equal(v.validateBranch({ location: { latitude: 51.5, longitude: -0.12 } }).ok, false);
  assert.equal(v.validateBranch({ location: { latitude: "x" } }).ok, false);
  assert.equal(v.validateBranch({ openMinutes: 1440 }).ok, false);
  assert.equal(v.validateBranch({ openMinutes: 540, closeMinutes: 1020 }).ok, true);
  assert.deepEqual(v.validateBranch({ operatingDays: ["Sun", "Mon"] }).value.operatingDays, ["Mon", "Sun"]);
  assert.equal(v.validateBranch({ operatingDays: ["Funday"] }).ok, false);
  assert.equal(v.validateBranch({ phone: "abc" }).ok, false);
});

test("drafts may hold empty fields, but a filled field must be valid", () => {
  const r = v.validateOrganization({ legalName: "", registrationNumber: "" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { legalName: "", registrationNumber: "" });
  assert.equal(v.validateOrganization({ legalName: "A" }).ok, false);
  assert.equal(v.validateOrganization({ legalForm: "club" }).ok, false);
  assert.equal(v.validateOrganization({ registrationNumber: "RC#12" }).ok, false);
  assert.equal(v.validateOrganization({ registrationNumber: "RC-12/2020" }).ok, true);
});

test("CNIC accepts the dashed and plain 13-digit forms only", () => {
  assert.equal(v.validateRepresentative({ cnic: "35202-1234567-1" }).value.cnic, "3520212345671");
  assert.equal(v.validateRepresentative({ cnic: "3520212345671" }).value.cnic, "3520212345671");
  for (const bad of ["35202-123456-1", "abcde-1234567-1", "352021234567"]) {
    assert.equal(v.validateRepresentative({ cnic: bad }).ok, false, bad);
  }
  assert.equal(v.formatCnic("3520212345671"), "35202-1234567-1");
  assert.equal(v.validateRepresentative({ isOwner: "yes" }).ok, false);
});

test("licence: number, real dates, not issued in the future, not expired, expiry after issue", () => {
  const ctx = { province: "Punjab", type: "bloodbank", now: NOW };
  assert.equal(v.validateLicence({ number: "PBTA/LHR/0042", issueDate: "2026-01-10", expiryDate: "2027-01-09" }, ctx).ok, true);
  assert.match(v.validateLicence({ issueDate: "2026-02-30" }, ctx).errors.issueDate, /valid date/);
  assert.match(v.validateLicence({ issueDate: "2027-01-01" }, ctx).errors.issueDate, /future/);
  assert.match(v.validateLicence({ expiryDate: "2026-12-21" }, ctx).errors.expiryDate, /expired/);
  assert.match(v.validateLicence({ issueDate: "2026-06-01", expiryDate: "2026-05-01" }, { ...ctx, now: Date.UTC(2026, 3, 1) }).errors.expiryDate, /after the issue date/);
  assert.match(v.validateLicence({ authorityCode: "XYZ" }, ctx).errors.authorityCode, /Punjab Blood Transfusion Authority/);
  assert.equal(v.validateLicence({ authorityCode: "PBTA" }, ctx).ok, true);
  assert.equal(v.validateLicence({ number: "ab" }, ctx).ok, false);
});

test("today is counted in Pakistan time", () => {
  // 20 Dec 2026, 20:00 UTC is already 21 Dec in Pakistan.
  assert.equal(v.pktToday(Date.UTC(2026, 11, 20, 20, 0, 0)), "2026-12-21");
});

test("normalized keys make spelling variants of one number equal", () => {
  assert.equal(v.normalizeKey("pbta/ lhr-0042"), v.normalizeKey("PBTA-LHR-0042"));
});

const complete = () => ({
  type: "bloodbank",
  organization: { legalName: "City Blood Bank", legalForm: "trust", registrationNumber: "T-123", registrationAuthority: "Registrar of Trusts" },
  branch: {
    name: "Main", phone: "042 111 222 333", province: "Punjab", city: "Lahore", fullAddress: "12 Mall Road",
    location: { latitude: 31.5, longitude: 74.3 }, open24h: true, operatingDays: ["Mon"],
  },
  representative: { fullName: "Ali Raza", designation: "Director", cnic: "3520212345671", isOwner: true },
  licence: { number: "PBTA-1", issueDate: "2026-01-01", expiryDate: "2027-01-01" },
});
const allDocs = ["licence", "legal_registration", "cnic_front", "cnic_back"].map((kind) => ({ kind }));

test("missing items list what is left, in wizard order, and is empty when complete", () => {
  assert.deepEqual(v.missingItems(complete(), allDocs, { now: NOW }), []);
  const empty = v.missingItems({ type: "bloodbank" }, [], { now: NOW });
  assert.equal(empty[0].section, "organization");
  assert.ok(empty.some((m) => m.section === "documents" && m.field === "licence"));
  assert.ok(!empty.some((m) => m.field === "authorization_letter"), "no letter needed until we know the person isn't the owner");
});

test("an authorization letter is required only when the representative isn't the owner", () => {
  const app = complete();
  app.representative.isOwner = false;
  assert.deepEqual(v.missingItems(app, allDocs, { now: NOW }).map((m) => m.field), ["authorization_letter"]);
  assert.deepEqual(v.missingItems(app, [...allDocs, { kind: "authorization_letter" }], { now: NOW }), []);
});

test("government bodies need no registration number; others do", () => {
  const app = complete();
  app.organization = { legalName: "District Hospital Blood Bank", legalForm: "government" };
  assert.deepEqual(v.missingItems(app, allDocs, { now: NOW }), []);
  app.organization.legalForm = "society";
  assert.deepEqual(v.missingItems(app, allDocs, { now: NOW }).map((m) => m.field), ["registrationNumber", "registrationAuthority"]);
});

test("a licence that expires while the draft waits shows up as missing", () => {
  const app = complete();
  app.licence.expiryDate = "2026-12-22";
  assert.deepEqual(v.missingItems(app, allDocs, { now: NOW }), []);
  const later = Date.UTC(2026, 11, 22, 5, 0, 0);
  assert.deepEqual(v.missingItems(app, allDocs, { now: later }).map((m) => m.message), ["The licence has expired"]);
});

test("hours: 24/7 or both times, and the two times must differ", () => {
  const app = complete();
  app.branch.open24h = false;
  assert.ok(v.missingItems(app, allDocs, { now: NOW }).some((m) => m.field === "hours"));
  app.branch.openMinutes = 540;
  app.branch.closeMinutes = 540;
  assert.ok(v.missingItems(app, allDocs, { now: NOW }).some((m) => m.field === "hours"));
  app.branch.closeMinutes = 1020;
  assert.deepEqual(v.missingItems(app, allDocs, { now: NOW }), []);
});
