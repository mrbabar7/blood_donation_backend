// Registering a blood bank and deciding about it, on a real MongoDB replica set and through
// the real routes: the new form, the second admin's part, what each Admin permission opens,
// a new branch, the branch's profile, and deleting the pictures of identity cards.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const h = require("./helpers/orgHarness")({ dbName: "bloodregistration" });
const b = require("./helpers/bloodBank")(h);

const APP = (id, rest = "") => `/organizations/applications/${id}${rest}`;
const R = (id, rest = "") => `/organizations/requests/${id}${rest}`;
const AR = (id, rest = "") => `/admin/organization-requests/${id}${rest}`;
const W = (orgId, rest) => `/organizations/workspace/${orgId}${rest}`;
const DAY = 24 * 3600 * 1000;
const Profile = () => require("../models/bloodBankProfileModel");
const ok = (r, status = 200) => {
  assert.equal(r.status, status, JSON.stringify(r.body));
  return r.body;
};
const refused = (r, status, code) => assert.deepEqual([r.status, r.body && r.body.code], [status, code], JSON.stringify(r.body));
const doctor = { fullName: "Dr Sana Malik", pmdcNumber: "12345-P" };

/** Everything passed and the approval proposed by `admin`. */
async function proposed(admin, over) {
  const x = await h.claimed(admin, over);
  await h.passAllChecks(admin, x.app.id);
  await h.passVideo(admin, x.app.id);
  ok(await h.call(admin, "POST", h.A(x.app.id, "/approve"), {}));
  return x;
}

test("the new form: components are required, the rest is checked but optional", async (t) => {
  if (h.skip(t)) return;
  const u = await h.makeUser();
  const config = ok(await h.call(u, "GET", "/organizations/config")).config;
  assert.equal(config.bloodBank.form, 2);
  assert.deepEqual(config.bloodBank.components.map((c) => c.key), ["whole_blood", "red_cells", "platelets", "plasma", "cryo"]);

  const app = await h.readyApp(u, { services: { components: [] } });
  assert.equal(app.form, 2);
  refused(await h.call(u, "POST", APP(app.id, "/submit"), { declarationAccepted: true }), 400, "INCOMPLETE");
  const save = (section, data) => h.call(u, "PUT", APP(app.id, `/sections/${section}`), { data });
  for (const [data, field] of [
    [{ components: ["gold"] }, "components"], [{ components: "red_cells" }, "components"], [{ facilities: ["helipad"] }, "facilities"], [{ email: "nope" }, "email"],
    [{ website: "javascript:alert(1)" }, "website"], [{ website: "https://user:pw@evil.pk" }, "website"], [{ secondPhone: "12" }, "secondPhone"], [{ hospitalBased: "yes" }, "hospitalBased"],
  ]) {
    const r = await save("services", data);
    refused(r, 400, "INVALID");
    assert.ok(r.body.errors[field], `${field}: ${JSON.stringify(r.body)}`);
  }
  refused(await save("licence", { kind: "golden" }), 400, "INVALID");
  refused(await save("constructor", {}), 400, "BAD_SECTION");

  ok(await save("services", { components: ["platelets", "red_cells", "red_cells"], facilities: ["parking"], hospitalBased: true, email: "Info@Bank.PK", website: "www.bank.pk" }));
  ok(await save("doctor", { fullName: doctor.fullName }));
  const missing = (await h.call(u, "POST", APP(app.id, "/submit"), { declarationAccepted: true })).body.errors.missing.map((m) => m.field).sort();
  assert.deepEqual(missing, ["parentHospital", "pmdcNumber"]);
  ok(await save("services", { parentHospital: "Jinnah Hospital" }));
  ok(await save("doctor", doctor));
  ok(await save("licence", { kind: "provisional" }));
  const sent = ok(await h.call(u, "POST", APP(app.id, "/submit"), { declarationAccepted: true })).application;
  assert.equal(sent.status, "submitted");
  assert.deepEqual(sent.services.components, ["red_cells", "platelets"]);
  assert.equal(sent.services.email, "info@bank.pk");
  assert.equal(sent.services.website, "https://www.bank.pk/");
  assert.equal(sent.licence.kind, "provisional");
  refused(await save("services", { components: ["plasma"] }), 409, "NOT_EDITABLE");
});

test("the other services keep the shared form; a blood bank can't be approved without its blood services", async (t) => {
  if (h.skip(t)) return;
  const u = await h.makeUser();
  const ambulance = await h.readyApp(u, { type: "ambulance" });
  assert.equal(ambulance.form, 1);
  assert.equal(ambulance.services, undefined);
  refused(await h.call(u, "PUT", APP(ambulance.id, "/sections/services"), { data: { components: ["plasma"] } }), 400, "BAD_SECTION");

  const admin = await h.makeAdmin();
  const { app } = await h.claimed(admin);
  await h.passAllChecks(admin, app.id);
  await h.passVideo(admin, app.id);
  await h.M.Application.updateOne({ _id: app.id }, { $set: { "services.components": [] } });
  const r = await h.call(admin, "POST", h.A(app.id, "/approve"), {});
  assert.equal(r.status, 400);
  assert.ok(ok(await h.call(admin, "GET", h.A(app.id))).application.approvalBlockers.some((b) => b.code === "MISSING_DETAILS"));
});

test("a reviewer can send single new fields back, and only those open again", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { app, user } = await h.claimed(admin);
  await h.passAllChecks(admin, app.id);
  ok(await h.call(admin, "POST", h.A(app.id, "/corrections"), { items: [{ section: "doctor", field: "pmdcNumber", reason: "The licence names a doctor" }] }));
  refused(await h.call(user, "PUT", APP(app.id, "/sections/services"), { data: { components: ["plasma"] } }), 400, "NOT_REQUESTED");
  ok(await h.call(user, "PUT", APP(app.id, "/sections/doctor"), { data: { pmdcNumber: "54321-P" } }));
  refused(await h.call(user, "POST", APP(app.id, "/submit"), { declarationAccepted: true }), 400, "INCOMPLETE");
  ok(await h.call(user, "PUT", APP(app.id, "/sections/doctor"), { data: { fullName: "Dr Sana Malik" } }));
  ok(await h.call(user, "POST", APP(app.id, "/submit"), { declarationAccepted: true }));
  const view = ok(await h.call(admin, "GET", h.A(app.id))).application;
  assert.equal(view.doctor.pmdcNumber, "54321-P");
  assert.equal(view.review.checks.responsible_doctor.result, null, "the check that covers it is open again");
  assert.equal(view.review.checks.legal_registration.result, "passed");
});

test("the second admin confirms three points, or sends it back; then only they or a platform admin can confirm", async (t) => {
  if (h.skip(t)) return;
  const [first, second, third] = [await h.makeAdmin(), await h.makeAdmin(), await h.makeAdmin()];
  const { app, user } = await proposed(first, { doctor });
  const confirm = (who, body = h.CONFIRMED) => h.call(who, "POST", h.A(app.id, "/approve/confirm"), body);
  const back = (who, reason = "The pin is on another street") => h.call(who, "POST", h.A(app.id, "/approve/send-back"), { reason });
  const r = await confirm(second, { confirmations: { licence: true, video: "yes" } });
  refused(r, 400, "INVALID");
  assert.deepEqual(Object.keys(r.body.errors), ["video", "location"]);

  refused(await back(first), 403, "SAME_ADMIN");
  refused(await back(second, "no"), 400, "INVALID");
  const returned = ok(await back(second)).application;
  assert.equal(returned.status, "in_review");
  assert.equal(returned.review.assignedTo, String(first._id), "the same reviewer goes on");
  assert.equal(returned.review.sentBack.reason, "The pin is on another street");
  refused(await back(second), 409, "NO_APPROVAL_PENDING");
  assert.equal(await h.M.Organization.countDocuments({ _id: (await h.M.Application.findById(app.id)).organizationId, status: "verified" }), 0);
  assert.equal(JSON.stringify(ok(await h.call(user, "GET", APP(app.id))).application).includes("another street"), false, "the applicant doesn't see it");

  ok(await h.call(first, "POST", h.A(app.id, "/approve"), {}));
  refused(await confirm(third), 403, "SENT_BACK");
  refused(await confirm(first), 403, "SAME_ADMIN");
  const done = ok(await confirm(await h.makeAdmin("platform_admin"))).application;
  assert.equal(done.status, "approved");
  const stored = await h.M.Application.findById(app.id).lean();
  const profile = await Profile().findById(stored.branchId).lean();
  assert.deepEqual([profile.components, profile.doctor], [["whole_blood", "red_cells"], doctor]);
});

test("an approval is saved completely or not at all, and once", async (t) => {
  if (h.skip(t)) return;
  const first = await h.makeAdmin();
  const { app } = await proposed(first);
  const stored = await h.M.Application.findById(app.id).lean();
  const state = async () => [
    (await h.M.Application.findById(app.id).lean()).status, (await h.M.Organization.findById(stored.organizationId).lean()).status,
    (await h.M.Branch.findById(stored.branchId).lean()).status, (await h.M.Membership.findOne({ organizationId: stored.organizationId }).lean()).status, await Profile().countDocuments({ _id: stored.branchId }),
  ];
  const before = await state();
  const profile = require("../services/bloodBank/profile");
  const real = profile.createFor;
  profile.createFor = async () => { throw new Error("the server stopped here"); };
  try {
    assert.equal((await h.call(await h.makeAdmin(), "POST", h.A(app.id, "/approve/confirm"), h.CONFIRMED)).status, 500);
  } finally {
    profile.createFor = real;
  }
  assert.deepEqual(await state(), before);

  const admins = [await h.makeAdmin(), await h.makeAdmin(), await h.makeAdmin()];
  const all = await Promise.all(admins.map((a) => h.call(a, "POST", h.A(app.id, "/approve/confirm"), h.CONFIRMED)));
  assert.equal(all.filter((r) => r.status === 200).length, 1, JSON.stringify(all.map((r) => r.body)));
  assert.deepEqual(await state(), ["approved", "verified", "active", "active", 1]);
  assert.equal(await h.M.Event.countDocuments({ applicationId: app.id, type: "approved" }), 1);
});

test("nobody decides about an organization they belong to", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const o = await h.approvedOrg(admin);
  const staff = await h.makeUser({ email: "both@example.test" });
  await h.M.Membership.create({ organizationId: o.orgId, userId: staff._id, role: "front_desk", status: "active" });
  const insider = await h.makeAdmin("platform_admin", { email: "Both@example.test" });
  const code = "CONFLICT_OF_INTEREST";
  ok(await h.call(admin, "POST", h.A(o.app.id, "/suspend"), { reason: "Complaint under investigation" }));
  refused(await h.call(insider, "POST", h.A(o.app.id, "/reinstate"), {}), 403, code);
  ok(await h.call(await h.makeAdmin(), "POST", h.A(o.app.id, "/reinstate"), {}));
  const branch = `/admin/organization-oversight/${o.orgId}/branches/${o.branch._id}`;
  ok(await h.call(admin, "POST", `${branch}/pause`, { reason: "Complaint about this branch" }));
  refused(await h.call(insider, "POST", `${branch}/resume`, {}), 403, code);

  const r = ok(await h.call(o.user, "POST", W(o.orgId, "/requests/licence-renewal"), { number: "REN-1", issueDate: h.day(-1), expiryDate: h.day(700) }), 201).request;
  ok(await h.call(o.user, "PUT", R(r.id, "/files/licence"), h.fileForm(h.PDF, "application/pdf")));
  ok(await h.call(o.user, "POST", R(r.id, "/submit"), {}));
  refused(await h.call(insider, "POST", AR(r.id, "/approve"), { method: "pbta_website", documentMatches: true }), 403, code);
});

test("three permissions: reviewing, suspending and monitoring each open only their own part", async (t) => {
  if (h.skip(t)) return;
  const Role = require("../models/roleModel");
  const perms = require("../config/adminPermissions");
  await Role.create([
    { key: "only_review", name: "R", permissions: ["approve_verification"], organizationsSplit: true },
    { key: "only_suspend", name: "S", permissions: ["suspend_organizations"], organizationsSplit: true },
    { key: "only_monitor", name: "M", permissions: ["monitor_organizations"], organizationsSplit: true },
    { key: "saved_before", name: "Old", permissions: ["approve_verification"] },
  ]);
  await perms.refreshCustomRoles();
  const o = await h.approvedOrg(await h.makeAdmin());
  const who = { review: await h.makeAdmin("only_review"), suspend: await h.makeAdmin("only_suspend"), monitor: await h.makeAdmin("only_monitor"), before: await h.makeAdmin("saved_before") };
  const branch = `/admin/organization-oversight/${o.orgId}/branches/${o.branch._id}`;
  const cases = [
    ["review", "GET", h.A(o.app.id)], ["review", "GET", "/admin/organization-applications"], ["review", "GET", "/admin/organization-requests"], ["review", "GET", "/admin/ambulance-oversight/vehicles"],
    ["review", "POST", h.A(o.app.id, "/approve/send-back")], ["review", "POST", AR(o.orgId, "/approve/send-back")],
    ["suspend", "POST", h.A(o.app.id, "/suspend")], ["suspend", "POST", h.A(o.app.id, "/reinstate")], ["suspend", "POST", `${branch}/pause`], ["suspend", "POST", `${branch}/resume`],
    ["monitor", "GET", "/admin/organization-oversight"], ["monitor", "GET", `/admin/organization-oversight/${o.orgId}`], ["monitor", "GET", "/admin/organization-oversight/report"],
    ["monitor", "GET", "/admin/organization-oversight/blood-requests"], ["monitor", "GET", "/admin/ambulance-oversight"], ["monitor", "GET", "/admin/hospital-oversight"],
  ];
  for (const [need, method, url] of cases) {
    for (const [name, admin] of Object.entries(who)) {
      const r = await h.call(admin, method, url, method === "POST" ? {} : undefined);
      assert.equal(r.status === 403, name !== need && name !== "before", `${name} ${method} ${url}: ${r.status}`);
    }
  }

  // Suspending doesn't show the application; monitoring shows no contact details of staff.
  const s = ok(await h.call(who.suspend, "POST", h.A(o.app.id, "/suspend"), { reason: "Complaint under investigation" })).application;
  assert.deepEqual(Object.keys(s).sort(), ["id", "organizationRecord", "status", "type"]);
  assert.equal(s.organizationRecord.standing, "suspended");
  const team = async (admin) => ok(await h.call(admin, "GET", `/admin/organization-oversight/${o.orgId}`)).team[0];
  assert.deepEqual([(await team(who.monitor)).email, (await team(who.monitor)).phone], ["", ""]);
  assert.equal((await team(who.before)).email, o.user.email);
});

/** A branch request with everything on it, sent for review. */
async function branchRequest(o, over = {}) {
  const s = h.sections();
  const r = ok(await h.call(o.user, "POST", W(o.orgId, "/requests/new-branch"), { branch: { ...s.branch, name: "Model Town" }, licence: { ...s.licence, kind: "regular" }, services: { components: ["platelets"] }, doctor, ...over }), 201).request;
  ok(await h.call(o.user, "PUT", R(r.id, "/files/licence"), h.fileForm(h.PDF, "application/pdf")));
  return r;
}

test("a new branch: its components, its licence and a short video check, then its own profile", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const o = await h.approvedOrg(admin);
  const r = await branchRequest(o, { services: {} });
  const sent = await h.call(o.user, "POST", R(r.id, "/submit"), {});
  refused(sent, 400, "INVALID");
  assert.ok(sent.body.errors.components);
  ok(await h.call(o.user, "PUT", R(r.id), { services: { components: ["platelets"] } }));
  ok(await h.call(o.user, "POST", R(r.id, "/submit"), {}));
  assert.equal(ok(await h.call(admin, "GET", AR(r.id))).request.videoRequired, true);

  const body = { method: "pbta_website", documentMatches: true, locationVerified: true };
  const video = { at: new Date(Date.now() - 3600e3).toISOString(), method: "google_meet", atBranch: true, originalLicence: true };
  const approve = (v) => h.call(admin, "POST", AR(r.id, "/approve"), { ...body, video: v });
  for (const [v, field] of [
    [undefined, "videoAt"], [{ ...video, at: new Date(Date.now() + DAY).toISOString() }, "videoAt"], [{ ...video, at: new Date(Date.now() - 61 * DAY).toISOString() }, "videoAt"],
    [{ ...video, method: "carrier pigeon" }, "videoMethod"], [{ ...video, originalLicence: false }, "videoConfirmations"],
  ]) {
    const x = await approve(v);
    refused(x, 400, "INVALID");
    assert.ok(x.body.errors[field], JSON.stringify(x.body));
  }
  assert.equal(await h.M.Branch.countDocuments({ organizationId: o.orgId }), 1);
  const both = await Promise.all([approve(video), approve(video)]);
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409], JSON.stringify(both.map((x) => x.body)));
  assert.equal(await h.M.Branch.countDocuments({ organizationId: o.orgId }), 2);
  const second = await h.M.Branch.findOne({ organizationId: o.orgId, isMain: false }).lean();
  assert.equal(second.status, "active");
  const p = await Profile().findById(second._id).lean();
  assert.deepEqual([p.components, p.licenceKind, p.doctor], [["platelets"], "regular", doctor]);
  const done = ok(await h.call(admin, "GET", AR(r.id))).request;
  assert.equal(done.review.checks.video.byName, admin.name);
  assert.equal(await h.M.Activity.countDocuments({ organizationId: o.orgId, type: "new_branch_approved" }), 1);
});

test("the branch profile: a manager of the branch edits it, reviewed facts change only with a renewal", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const o = await h.approvedOrg(admin, { doctor });
  const A = String(o.branch._id);
  const B = String((await b.secondBranch(o.org, o.branch))._id);
  const url = (id, orgId = o.orgId) => W(orgId, `/branches/${id}/blood-profile`);
  const manager = await b.member(o.orgId, "manager", [B]);
  const desk = await b.member(o.orgId, "front_desk");
  const first = ok(await h.call(o.user, "GET", url(A)));
  assert.equal(first.profile.canEdit, true);
  assert.equal(ok(await h.call(desk, "GET", url(A))).profile.canEdit, false);
  refused(await h.call(desk, "PUT", url(A), { components: ["plasma"] }), 403, "NOT_ALLOWED");
  assert.equal((await h.call(manager, "PUT", url(A), { components: ["plasma"] })).status, 403);
  assert.equal((await h.call(await h.makeUser(), "GET", url(A))).status, 404);
  const other = await h.approvedOrg(admin);
  assert.equal((await h.call(other.user, "GET", url(A, other.orgId))).status, 404, "another bank's branch");

  refused(await h.call(o.user, "PUT", url(A), { components: [] }), 400, "INVALID");
  refused(await h.call(manager, "PUT", url(B), { facilities: ["parking"] }), 400, "INVALID"); // no components yet
  ok(await h.call(manager, "PUT", url(B), { components: ["cryo"], facilities: ["parking"] }));
  const saved = ok(await h.call(o.user, "PUT", url(A), { components: ["plasma"], doctor: { fullName: "Someone Else", pmdcNumber: "1" }, licenceKind: "regular", updatedAt: first.profile.updatedAt })).profile;
  assert.deepEqual([saved.components, saved.doctor, saved.licenceKind], [["plasma"], doctor, ""]);
  refused(await h.call(o.user, "PUT", url(A), { components: ["cryo"], updatedAt: first.profile.updatedAt }), 409, "STALE");

  refused(await h.call(o.user, "PUT", url(A), { components: ["cryo"], updatedAt: "yesterday" }), 409, "STALE");

  const r = ok(await h.call(o.user, "POST", W(o.orgId, "/requests/licence-renewal"), { branchId: A, number: `REN-${A}`, issueDate: h.day(-1), expiryDate: h.day(700), kind: "regular", doctor: { fullName: "Dr New", pmdcNumber: "99-P" } }), 201).request;
  ok(await h.call(o.user, "PUT", R(r.id, "/files/licence"), h.fileForm(h.PDF, "application/pdf")));
  ok(await h.call(o.user, "POST", R(r.id, "/submit"), {}));
  // Two reviewers at the same moment: approved once.
  const both = await Promise.all([admin, await h.makeAdmin()].map((who) => h.call(who, "POST", AR(r.id, "/approve"), { method: "pbta_website", documentMatches: true })));
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409], JSON.stringify(both.map((x) => x.body)));
  assert.equal(await h.M.Activity.countDocuments({ organizationId: o.orgId, type: "licence_renewal_approved" }), 1);
  assert.equal((await h.M.Branch.findById(A).lean()).licence.number, `REN-${A}`);
  const after = ok(await h.call(o.user, "GET", url(A))).profile;
  assert.deepEqual([after.licenceKind, after.doctor.fullName, after.components], ["regular", "Dr New", ["plasma"]]);
});

/** An ownership transfer the new owner accepted. */
async function transfer(o) {
  const next = await h.makeUser();
  const r = ok(await h.call(o.user, "POST", W(o.orgId, "/requests/ownership-transfer"), { contact: next.email }), 201).request;
  for (const k of ["cnic_front", "cnic_back"]) ok(await h.call(next, "PUT", R(r.id, `/files/${k}`), h.fileForm(h.PNG, "image/png")));
  ok(await h.call(next, "POST", R(r.id, "/accept"), { fullName: "Bilal Ahmed", designation: "Director", cnic: "35202-7654321-3", declarationAccepted: true }));
  return { id: r.id, next };
}

test("an ownership transfer can be sent back as well", async (t) => {
  if (h.skip(t)) return;
  const [first, second, third] = [await h.makeAdmin(), await h.makeAdmin(), await h.makeAdmin()];
  const o = await h.approvedOrg(first);
  const { id, next } = await transfer(o);
  assert.equal(ok(await h.call(next, "GET", R(id))).request.organizationType, "bloodbank", "the new owner's page needs it before they are a member");
  const approve = (who) => h.call(who, "POST", AR(id, "/approve"), { identityVerified: true });
  const back = (who) => h.call(who, "POST", AR(id, "/approve/send-back"), { reason: "The picture can't be read" });
  refused(await back(second), 409, "NO_APPROVAL_PENDING");
  ok(await approve(first));
  refused(await back(first), 403, "SAME_ADMIN");
  assert.equal(ok(await back(second)).request.review.sentBack.byName, second.name);
  ok(await approve(first));
  refused(await approve(third), 403, "SENT_BACK");
  assert.equal(ok(await approve(second)).request.status, "approved");
  assert.equal((await h.M.Membership.findOne({ organizationId: o.orgId, userId: next._id }).lean()).role, "owner");
});

test("pictures of identity cards are deleted after the set time; the check, the licence and older records stay", async (t) => {
  if (h.skip(t)) return;
  const jobs = require("../services/bloodBank/jobs");
  const admin = await h.makeAdmin();
  const old = await h.approvedOrg(admin);
  await h.M.Application.updateOne({ _id: old.app.id }, { $set: { form: 1 } }); // from before this form
  const o = await h.approvedOrg(admin);
  const waiting = await h.claimed(admin);
  const { id: transferId } = await transfer(o);
  ok(await h.call(admin, "POST", AR(transferId, "/reject"), { note: "The papers don't match the person" }));
  const docs = (appId) => h.M.Document.find({ applicationId: appId }).lean();
  const cnics = async (appId) => (await docs(appId)).filter((d) => d.kind.startsWith("cnic"));
  const pictures = await cnics(o.app.id);

  await jobs.runDaily({ now: Date.now() + 29 * DAY });
  assert.equal((await cnics(o.app.id)).filter((d) => d.status === "erased").length, 0, "not yet");

  // The file store fails once: nothing is marked as deleted, and the next run finishes.
  const later = Date.now() + 31 * DAY;
  const real = h.store.remove;
  h.store.remove = async () => ({ result: "error" });
  await jobs.runDaily({ now: later });
  h.store.remove = real;
  assert.equal((await cnics(o.app.id)).filter((d) => d.status === "erased").length, 0);
  assert.equal((await h.M.Application.findById(o.app.id).lean()).identityErasedAt, null);
  await jobs.runDaily({ now: later });

  for (const d of await cnics(o.app.id)) {
    assert.deepEqual([d.status, d.storage.publicId, d.originalName], ["erased", "", ""]);
    refused(await h.call(admin, "GET", h.A(o.app.id, `/documents/${d._id}/link`)), 410, "ERASED");
    assert.equal((await h.call(o.user, "GET", APP(o.app.id, `/documents/${d._id}/link`))).status, 404);
  }
  for (const d of pictures) assert.equal(h.store.files.has(d.storage.publicId), false);
  assert.ok((await docs(o.app.id)).filter((d) => !d.kind.startsWith("cnic")).every((d) => d.status === "current" && h.store.files.has(d.storage.publicId)));
  const view = ok(await h.call(admin, "GET", h.A(o.app.id))).application;
  assert.equal(view.review.checks.representative_identity.byName, admin.name);
  const tr = await h.M.Request.findById(transferId).lean();
  assert.ok(tr.identityErasedAt && tr.files.every((f) => f.status === "erased" && !f.storage.publicId));

  assert.ok((await cnics(old.app.id)).every((d) => d.status === "current"), "an application from before is never touched");
  assert.ok((await cnics(waiting.app.id)).every((d) => d.status === "current"), "still being reviewed");
  assert.equal(await mongoose.connection.db.collection("blood_bank_profiles").countDocuments({ organizationId: o.org._id }), 1);
});

test("a blood bank needs the doctor and the location checked too, and sees only how many checks are done", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { app, user } = await h.claimed(admin);
  const progress = async () => ok(await h.call(user, "GET", APP(app.id))).application.review.progress;
  assert.deepEqual(await progress(), { passed: 0, total: 5 });
  await h.passAllChecks(admin, app.id);
  assert.deepEqual(await progress(), { passed: 5, total: 5 });
  const pass = (key, result) => h.call(admin, "PUT", h.A(app.id, `/checks/${key}`), { result });
  const view = ok(await pass("location", null)).application;
  assert.ok(view.requiredChecks.includes("responsible_doctor"));
  assert.ok(view.approvalBlockers.some((x) => x.check === "location"));
  assert.deepEqual(await progress(), { passed: 4, total: 5 });
  await pass("location", "passed");
  // Moving the pin opens the location check again, and nothing else.
  ok(await h.call(admin, "POST", h.A(app.id, "/corrections"), { items: [{ section: "branch", field: "location", reason: "The pin is on another street" }] }));
  ok(await h.call(user, "PUT", APP(app.id, "/sections/branch"), { data: { location: { latitude: 31.52, longitude: 74.35 } } }));
  ok(await h.call(user, "POST", APP(app.id, "/submit"), { declarationAccepted: true }));
  assert.deepEqual(await progress(), { passed: 4, total: 5 });
  assert.ok(!/passed by|licence_details/.test(JSON.stringify(ok(await h.call(user, "GET", APP(app.id))).application.review)));
});
