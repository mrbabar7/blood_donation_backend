// Hospitals on a real MongoDB: registration with the Punjab Healthcare Commission as the
// authority, hospital staff roles, departments and services with fees and referral rules,
// availability and beds, public discovery filters, patient requests (appointments, beds,
// questions) with their answers, expiry, closing and suspension, the dashboard, and admin
// oversight (no patient names, phones or notes).
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "orghospital" });

const W = (orgId, rest = "") => `/organizations/workspace/${orgId}${rest}`;
const R = (orgId, id = "", rest = "") => W(orgId, `/care-requests${id ? `/${id}` : ""}${rest}`);
const HOSP = { type: "hospital", organization: { legalName: "City Care Hospital Trust", tradingName: "City Care Hospital", legalForm: "trust" } };
const HOUR = 3600 * 1000;

async function join(by, orgId, role, branchIds = []) {
  const who = await h.makeUser({ name: `${role} person` });
  const r = await h.call(by, "POST", W(orgId, "/team/invitations"), { contact: who.email, role, branchIds: branchIds.map(String) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const a = await h.call(who, "POST", `/organizations/invitations/${r.body.invitation.id}/accept`, {});
  assert.equal(a.status, 200, JSON.stringify(a.body));
  return who;
}

/** An approved hospital with departments, services, beds, a coordinator and reception. */
async function readyHospital(admin) {
  const s = await h.approvedOrg(admin, HOSP);
  const coordinator = await join(s.user, s.orgId, "coordinator");
  const reception = await join(s.user, s.orgId, "reception");
  let r = await h.call(s.user, "POST", W(s.orgId, "/care/departments"), { branchId: String(s.branch._id), key: "radiology", phone: "042 111 222 333", hours: "8 am to 8 pm" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  let radiology = r.body.department;
  r = await h.call(coordinator, "POST", W(s.orgId, `/care/departments/${radiology.id}/services`), { key: "mri", feeMin: 8000, feeMax: 12000, revision: radiology.revision });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  radiology = r.body.department;
  r = await h.call(coordinator, "POST", W(s.orgId, `/care/departments/${radiology.id}/services`), { key: "ct_scan", needsReferral: true, revision: radiology.revision });
  radiology = r.body.department;
  r = await h.call(coordinator, "POST", W(s.orgId, "/care/departments"), { branchId: String(s.branch._id), key: "icu" });
  let icu = r.body.department;
  r = await h.call(coordinator, "POST", W(s.orgId, `/care/departments/${icu.id}/services`), { key: "icu_bed", revision: icu.revision });
  icu = r.body.department;
  r = await h.call(coordinator, "POST", W(s.orgId, `/care/departments/${icu.id}/services`), { key: "other", name: "Visiting hours", mode: "enquiry", revision: icu.revision });
  icu = r.body.department;
  r = await h.call(coordinator, "POST", W(s.orgId, "/care/departments"), { branchId: String(s.branch._id), key: "emergency" });
  let er = r.body.department;
  r = await h.call(coordinator, "POST", W(s.orgId, `/care/departments/${er.id}/services`), { key: "emergency_care", revision: er.revision });
  er = r.body.department;
  r = await h.call(reception, "PUT", W(s.orgId, `/care/beds/${s.branch._id}`), { beds: [{ kind: "general", total: 40, free: 6 }, { kind: "icu", total: 8, free: 2 }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const svc = (d, key) => d.services.find((x) => x.key === key);
  return { ...s, coordinator, reception, radiology, icu, er, svc };
}

const ask = (who, s, dept, service, over = {}) =>
  h.call(who, "POST", "/organizations/hospital-requests", {
    listingId: String(s.listing._id),
    departmentId: dept.id,
    serviceId: service.id,
    patient: { name: "Sana Malik", age: 34, sex: "female", relation: "self" },
    contactPhone: "0300 7654321",
    note: "Back pain for two weeks",
    preferredDate: h.day(3),
    preferredWindow: "morning",
    ...over,
  });

test("a hospital registers with the Punjab Healthcare Commission; its listing is bookable and older listings stay call-only", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const oldOwner = await h.makeUser();
  const legacy = await h.M.Hospital.create({
    name: "Old General Hospital", email: oldOwner.email, orgType: "Private", phone: "042 7654321", category: ["General"], address: "Old Road, Lahore", isVerified: true,
  });
  const cfg = await h.call(null, "GET", "/organizations/config");
  assert.ok(cfg.body.config.openTypes.includes("hospital"));
  assert.equal(cfg.body.config.licensingAuthorities.Punjab.hospital.code, "PHC");

  // The licence check needs a PHC method, not a PBTA one.
  const { app } = await h.claimed(admin, HOSP);
  let r = await h.call(admin, "PUT", h.A(app.id, "/checks/licence_pbta"), { result: "passed", method: "pbta_website" });
  assert.equal(r.status, 400);
  r = await h.call(admin, "GET", "/admin/organization-applications?tab=in_review&type=hospital");
  assert.ok(r.body.items.length >= 1 && r.body.items.every((x) => x.type === "hospital"));
  r = await h.call(admin, "GET", "/admin/organization-applications/config");
  assert.ok(r.body.config.methodsByAuthority.PHC.some((m) => m.key === "phc_portal"));

  const s = await h.approvedOrg(admin, HOSP);
  assert.equal(s.org.type, "hospital");
  assert.ok(s.listing && s.listing.isVerified, "listing in the hospital directory");
  assert.equal(s.listing.orgType, "Trust / Charitable");
  assert.ok(h.notes.some((n) => /Your hospital is verified/.test(n.title || "")), JSON.stringify(h.notes.map((n) => n.title)));

  require("../utils/ttlCache").clear();
  r = await h.call(null, "GET", "/forms/hospitals?limit=30");
  const mine = r.body.data.find((x) => String(x._id) === String(s.listing._id));
  const old = r.body.data.find((x) => String(x._id) === String(legacy._id));
  assert.equal(mine.bookable, true);
  assert.equal(mine.email, undefined, "no contact email for verified hospitals");
  assert.equal(old.bookable, false, "old listings stay listed");
  r = await h.call(null, "GET", "/forms/hospitals?limit=30&bookable=1");
  assert.ok(r.body.data.every((x) => x.bookable));

  // Old listings can't take requests, and their public care page says so.
  r = await h.call(null, "GET", `/organizations/hospitals/${legacy._id}/care`);
  assert.equal(r.body.bookable, false);
  const seeker = await h.makeUser();
  r = await h.call(seeker, "POST", "/organizations/hospital-requests", { listingId: String(legacy._id), departmentId: String(legacy._id), serviceId: String(legacy._id), patient: { name: "Ali" }, contactPhone: "0300 1234567" });
  assert.equal(r.body.code, "NOT_BOOKABLE");
});

test("hospital roles: coordinator and reception; reception can't change departments; other types' features are refused", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await readyHospital(admin);
  let r = await h.call(s.user, "GET", W(s.orgId, "/team"));
  assert.deepEqual(r.body.roles, ["owner", "manager", "coordinator", "reception"]);
  assert.deepEqual(r.body.assignableRoles.sort(), ["coordinator", "manager", "reception"]);
  r = await h.call(s.reception, "POST", W(s.orgId, "/care/departments"), { branchId: String(s.branch._id), key: "dental" });
  assert.equal(r.status, 403);
  r = await h.call(s.reception, "GET", W(s.orgId, "/care"));
  assert.equal(r.status, 200);
  assert.equal(r.body.canManage, false);
  assert.equal(r.body.canUpdateAvailability, true);
  r = await h.call(s.user, "GET", W(s.orgId, "/inventory"));
  assert.ok([403, 404].includes(r.status), "no blood inventory for a hospital");
  r = await h.call(s.user, "GET", W(s.orgId, "/fleet/vehicles"));
  assert.equal(r.status, 404, "no fleet for a hospital");
  r = await h.call(s.user, "POST", W(s.orgId, "/team/invitations"), { contact: "x@example.test", role: "driver" });
  assert.ok([400, 403].includes(r.status), "ambulance roles can't be given at a hospital");
  r = await h.call(s.coordinator, "GET", W(s.orgId, "/dashboard"));
  const perms = r.body.dashboard.you.permissions;
  assert.ok(perms.includes("departments.manage") && perms.includes("intake.manage"));
  assert.ok(!perms.includes("inventory.view") && !perms.includes("fleet.view"));
  // Someone outside the hospital sees nothing.
  r = await h.call(await h.makeUser(), "GET", W(s.orgId, "/care"));
  assert.equal(r.status, 404);
});

test("departments and services: duplicates, revisions, fee rules, availability and beds feed the listing and search", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await readyHospital(admin);
  let r = await h.call(s.coordinator, "POST", W(s.orgId, "/care/departments"), { branchId: String(s.branch._id), key: "radiology" });
  assert.equal(r.body.code, "DEPARTMENT_EXISTS");
  r = await h.call(s.coordinator, "POST", W(s.orgId, "/care/departments"), { branchId: String(s.branch._id), key: "other" });
  assert.equal(r.status, 400, "an 'other' department needs a name");
  r = await h.call(s.coordinator, "POST", W(s.orgId, `/care/departments/${s.radiology.id}/services`), { key: "mri" });
  assert.equal(r.body.code, "SERVICE_EXISTS");
  r = await h.call(s.coordinator, "POST", W(s.orgId, `/care/departments/${s.radiology.id}/services`), { key: "xray", feeMin: 500, feeMax: 100 });
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.feeMax);
  // Two people editing: the second with an old revision is refused.
  r = await h.call(s.coordinator, "PUT", W(s.orgId, `/care/departments/${s.radiology.id}`), { hours: "24 hours", revision: s.radiology.revision });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(s.user, "PUT", W(s.orgId, `/care/departments/${s.radiology.id}`), { hours: "9 to 5", revision: s.radiology.revision });
  assert.equal(r.body.code, "STALE");

  // Beds: free can't exceed total; a stale revision is refused.
  r = await h.call(s.reception, "PUT", W(s.orgId, `/care/beds/${s.branch._id}`), { beds: [{ kind: "icu", total: 2, free: 3 }] });
  assert.equal(r.status, 400);
  r = await h.call(s.reception, "PUT", W(s.orgId, `/care/beds/${s.branch._id}`), { beds: [{ kind: "icu", total: 8, free: 0 }], revision: 0 });
  assert.equal(r.body.code, "STALE");

  // Search follows services, departments and free beds.
  require("../utils/ttlCache").clear();
  const ids = async (qs) => (await h.call(null, "GET", `/forms/hospitals?limit=30&${qs}`)).body.data.map((x) => String(x._id));
  const me = String(s.listing._id);
  assert.ok((await ids("service=mri")).includes(me));
  assert.ok(!(await ids("service=dialysis_session")).includes(me));
  assert.ok((await ids("department=icu")).includes(me));
  assert.ok((await ids("bed=icu")).includes(me));
  assert.ok(!(await ids("bed=nicu")).includes(me));
  // Unavailable services drop out of the bookable service search but stay listed.
  const mri = s.svc(s.radiology, "mri");
  r = await h.call(s.reception, "POST", W(s.orgId, `/care/departments/${s.radiology.id}/services/${mri.id}/availability`), { availability: "unavailable", note: "Machine under repair" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  require("../utils/ttlCache").clear();
  assert.ok(!(await ids("service=mri&bookable=1")).includes(me));
  assert.ok((await ids("service=mri")).includes(me));

  // The public care page shows services, fees and beds, nothing internal.
  r = await h.call(null, "GET", `/organizations/hospitals/${me}/care`);
  assert.equal(r.status, 200);
  assert.equal(r.body.bookable, true);
  const rad = r.body.departments.find((d) => d.key === "radiology");
  assert.equal(rad.services.find((x) => x.key === "mri").availability, "unavailable");
  assert.equal(rad.services.find((x) => x.key === "mri").feeMin, 8000);
  assert.equal(r.body.beds.beds.find((b) => b.kind === "icu").free, 2);
  assert.equal(rad.revision, undefined);
  r = await h.call(null, "GET", "/organizations/hospitals/catalogue");
  assert.ok(r.body.catalogue.services.some((x) => x.key === "mri" && x.mode === "appointment"));
});

test("patient requests: rules, appointment, bed hold and question answered, decline, no-show, races and limits", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await readyHospital(admin);
  const seeker = await h.makeUser();
  const mri = s.svc(s.radiology, "mri");
  const ct = s.svc(s.radiology, "ct_scan");
  const bed = s.svc(s.icu, "icu_bed");
  const q = s.svc(s.icu, "other");
  const emergency = s.svc(s.er, "emergency_care");

  let r = await ask(seeker, s, s.er, emergency);
  assert.equal(r.body.code, "EMERGENCY_CALL");
  r = await ask(seeker, s, s.radiology, ct);
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.hasReferral);
  r = await ask(seeker, s, s.radiology, mri, { preferredDate: h.day(-1) });
  assert.ok(r.body.errors.preferredDate);
  r = await ask(seeker, s, s.icu, q, { note: "" });
  assert.ok(r.body.errors.note);

  h.notes.length = 0;
  r = await ask(seeker, s, s.radiology, mri);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const appt = r.body.request;
  assert.equal(appt.status, "pending");
  assert.equal(appt.branch.phone, "", "the branch phone shows once accepted");
  const told = h.notes.filter((n) => n.title === "MRI requested").map((n) => String(n.userId)).sort();
  assert.deepEqual(told, [s.user._id, s.coordinator._id, s.reception._id].map(String).sort());
  r = await ask(seeker, s, s.radiology, mri);
  assert.equal(r.body.code, "DUPLICATE_REQUEST");

  // Two staff answer at once: one wins.
  const when = new Date(Date.now() + 2 * 24 * HOUR).toISOString();
  const [a1, a2] = await Promise.all([
    h.call(s.reception, "POST", R(s.orgId, appt.id, "/accept"), { scheduledAt: when, instructions: "Bring your old reports", revision: appt.revision }),
    h.call(s.coordinator, "POST", R(s.orgId, appt.id, "/decline"), { reason: "fully_booked", revision: appt.revision }),
  ]);
  assert.deepEqual([a1.status, a2.status].sort(), [200, 409]);
  const accepted = a1.status === 200;
  r = await h.call(seeker, "GET", `/organizations/hospital-requests/${appt.id}`);
  if (accepted) {
    assert.equal(r.body.request.status, "accepted");
    assert.ok(r.body.request.branch.phone, "the patient sees the phone once accepted");
    r = await h.call(s.reception, "POST", R(s.orgId, appt.id, "/no-show"), {});
    assert.equal(r.body.code, "TOO_EARLY");
    r = await h.call(s.reception, "POST", R(s.orgId, appt.id, "/complete"), {});
    assert.equal(r.status, 200);
    assert.equal(r.body.request.status, "completed");
  } else assert.equal(r.body.request.status, "declined");

  // Bed: accepted with a hold; the hold ends on its own.
  r = await ask(seeker, s, s.icu, bed);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const bedReq = r.body.request;
  assert.equal(bedReq.mode, "bed");
  assert.equal(bedReq.bedKind, "icu");
  r = await h.call(s.reception, "POST", R(s.orgId, bedReq.id, "/accept"), { holdHours: 20 });
  assert.equal(r.status, 400);
  r = await h.call(s.reception, "POST", R(s.orgId, bedReq.id, "/accept"), { holdHours: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await require("../services/organizations/careRequests").expireDue({ now: Date.now() + 3 * HOUR });
  r = await h.call(seeker, "GET", `/organizations/hospital-requests/${bedReq.id}`);
  assert.equal(r.body.request.status, "expired");
  assert.ok(h.notes.some((n) => n.title === "Bed hold ended"));

  // Question: answered closes it.
  r = await ask(seeker, s, s.icu, q, { note: "Can two family members visit at night?" });
  const question = r.body.request;
  r = await h.call(s.coordinator, "POST", R(s.orgId, question.id, "/accept"), { answer: "One visitor, 6 to 8 pm." });
  assert.equal(r.body.request.status, "answered");
  r = await h.call(seeker, "GET", "/organizations/hospital-requests");
  assert.equal(r.body.requests.find((x) => x.id === question.id).answer, "One visitor, 6 to 8 pm.");

  // Declining "other" needs a note; reception at another branch can't see it.
  r = await ask(seeker, s, s.radiology, ct, { hasReferral: true });
  const ctReq = r.body.request;
  r = await h.call(s.coordinator, "POST", R(s.orgId, ctReq.id, "/decline"), { reason: "other" });
  assert.equal(r.status, 400);
  r = await h.call(s.coordinator, "POST", R(s.orgId, ctReq.id, "/decline"), { reason: "needs_referral" });
  assert.equal(r.body.request.status, "declined");

  // At most 5 open requests per person.
  const many = await h.makeUser();
  const extra = [];
  for (const key of ["xray", "ultrasound", "ecg", "echo", "lab_tests", "vaccination"]) {
    const d = (await h.call(s.coordinator, "GET", W(s.orgId, "/care"))).body.branches[0].departments.find((x) => x.id === s.radiology.id);
    const added = await h.call(s.coordinator, "POST", W(s.orgId, `/care/departments/${s.radiology.id}/services`), { key, revision: d.revision });
    extra.push(added.body.department.services.find((x) => x.key === key));
  }
  for (let i = 0; i < 5; i++) assert.equal((await ask(many, s, s.radiology, extra[i])).status, 201);
  r = await ask(many, s, s.radiology, extra[5]);
  assert.equal(r.body.code, "TOO_MANY_OPEN");
  // Patients cancel their own.
  const mineList = (await h.call(many, "GET", "/organizations/hospital-requests")).body.requests;
  r = await h.call(many, "POST", `/organizations/hospital-requests/${mineList[0].id}/cancel`, { reason: "went_elsewhere" });
  assert.equal(r.body.request.status, "cancelled");
  r = await h.call(seeker, "POST", `/organizations/hospital-requests/${mineList[1].id}/cancel`, {});
  assert.equal(r.status, 404, "not someone else's");
});

test("unanswered requests expire; removing a service, closing a branch and suspension close what's open; dashboard alerts", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await readyHospital(admin);
  const seeker = await h.makeUser();
  const mri = s.svc(s.radiology, "mri");
  const bed = s.svc(s.icu, "icu_bed");
  let r = await ask(seeker, s, s.icu, bed);
  const bedReq = r.body.request;
  r = await ask(seeker, s, s.radiology, mri);
  const mriReq = r.body.request;

  r = await h.call(s.user, "GET", W(s.orgId, "/dashboard"));
  let d = r.body.dashboard;
  assert.equal(d.careRequests.waiting, 2);
  assert.ok(d.alerts.some((a) => a.code === "CARE_REQUESTS_WAITING" && a.severity === "critical"), "a bed waiting is critical");
  assert.equal(d.hospital.departments, 3);
  assert.equal(d.fleet, null);

  h.notes.length = 0;
  await require("../services/organizations/careRequests").expireDue({ now: Date.now() + 3 * HOUR });
  assert.equal((await h.M.CareRequest.findById(bedReq.id).lean()).status, "expired", "bed requests expire after 2 hours");
  assert.equal((await h.M.CareRequest.findById(mriReq.id).lean()).status, "pending", "appointments wait 48 hours");
  assert.ok(h.notes.some((n) => n.title === "No answer yet" && String(n.userId) === String(seeker._id)));

  // Removing a service ends its open requests.
  const rad = (await h.call(s.coordinator, "GET", W(s.orgId, "/care"))).body.branches[0].departments.find((x) => x.id === s.radiology.id);
  r = await h.call(s.coordinator, "POST", W(s.orgId, `/care/departments/${s.radiology.id}/services/${mri.id}/remove`), { revision: rad.revision });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await h.M.CareRequest.findById(mriReq.id).lean()).status, "cancelled");

  // Stale beds raise an alert.
  await h.M.Availability.updateOne({ branchId: s.branch._id }, { $set: { reportedAt: new Date(Date.now() - 13 * HOUR) } });
  r = await h.call(s.reception, "GET", W(s.orgId, "/dashboard"));
  assert.ok(r.body.dashboard.alerts.some((a) => a.code === "BEDS_STALE"));

  // A second branch: closing it ends its requests.
  const b2 = await h.M.Branch.create({
    organizationId: s.org._id, status: "active", isMain: false, name: "Johar Town", phone: s.branch.phone,
    address: { ...s.branch.address, fullAddress: "5 Johar Town", key: "" }, location: s.branch.location,
    open24h: true, licence: { ...s.branch.licence, number: `${s.branch.licence.number}-J`, key: `${s.branch.licence.key}j` }, dedupeActive: false,
  });
  r = await h.call(s.coordinator, "POST", W(s.orgId, "/care/departments"), { branchId: String(b2._id), key: "general_medicine" });
  let gm = r.body.department;
  r = await h.call(s.coordinator, "POST", W(s.orgId, `/care/departments/${gm.id}/services`), { key: "opd_consultation", revision: gm.revision });
  gm = r.body.department;
  const l2 = await h.M.Hospital.findOne({ branchId: b2._id }).lean();
  assert.ok(l2 && l2.isVerified, "second branch listed");
  r = await h.call(seeker, "POST", "/organizations/hospital-requests", {
    listingId: String(l2._id), departmentId: gm.id, serviceId: gm.services[0].id, patient: { name: "Sana" }, contactPhone: "0300 7654321", preferredDate: h.day(1),
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const opd = r.body.request;
  r = await h.call(s.user, "POST", W(s.orgId, `/branches/${b2._id}/close`), { reason: "Merged" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await h.M.CareRequest.findById(opd.id).lean()).cancelledBy, "system");

  // Suspension closes waiting requests and stops new ones and answers.
  r = await ask(seeker, s, s.icu, bed);
  const waiting = r.body.request;
  r = await h.call(admin, "POST", h.A(s.app.id, "/suspend"), { reason: "Licence under inquiry" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await h.M.CareRequest.findById(waiting.id).lean()).status, "cancelled");
  r = await ask(await h.makeUser(), s, s.icu, bed);
  assert.equal(r.status, 409);
  r = await h.call(s.reception, "PUT", W(s.orgId, `/care/beds/${s.branch._id}`), { beds: [{ kind: "icu", total: 8, free: 1 }] });
  assert.equal(r.status, 423);
  r = await h.call(s.reception, "GET", W(s.orgId, "/care-requests?status=closed"));
  assert.equal(r.status, 200, "staff can still look while suspended");
});

test("oversight: flags and figures across hospitals without patient data; audited", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await readyHospital(admin);
  const seeker = await h.makeUser();
  await ask(seeker, s, s.radiology, s.svc(s.radiology, "mri"));
  let r = await h.call(admin, "GET", "/admin/hospital-oversight");
  assert.equal(r.status, 200);
  const row = r.body.items.find((x) => x.id === s.orgId);
  assert.equal(row.departments, 3);
  assert.equal(row.requests.waiting, 1);
  assert.equal(row.bedsFree, 8);
  r = await h.call(admin, "GET", `/admin/hospital-oversight/${s.orgId}`);
  assert.equal(r.status, 200);
  const text = JSON.stringify(r.body);
  assert.ok(!text.includes("0300 7654321") && !text.includes("Sana Malik") && !text.includes("Back pain"), "no patient data");
  assert.ok(h.audits.some((a) => /Opened the oversight page of the hospital/.test(a.action)));
  r = await h.call(admin, "GET", `/admin/hospital-oversight/requests?orgId=${s.orgId}`);
  assert.equal(r.body.items.length, 1);
  assert.equal(r.body.items[0].serviceName, "MRI");
  assert.ok(!JSON.stringify(r.body).includes("Sana"));
  const desk = await h.makeAdmin("support_agent").catch(() => null);
  if (desk) {
    r = await h.call(desk, "GET", "/admin/hospital-oversight");
    assert.equal(r.status, 403);
  }
});
