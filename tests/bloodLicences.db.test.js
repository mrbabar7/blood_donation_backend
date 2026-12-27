// Licences of blood banks, branch by branch, on a real MongoDB replica set: an expired
// licence stops its own branch, is never called a suspension, and a renewal ends it.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bloodlicences" });
const b = require("./helpers/bloodBank")(h);
const review = () => require("../services/organizations/review");

const W = (orgId, rest = "") => `/organizations/workspace/${orgId}${rest}`;
const ok = (r, status = 200) => {
  assert.equal(r.status, status, JSON.stringify(r.body));
  return r.body;
};

const expire = (id, days) => h.M.Branch.updateOne({ _id: id }, { $set: { "licence.expiryDate": h.day(days) } });
const mine = async (o, who = o.user) => ok(await h.call(who, "GET", "/organizations/workspace")).organizations.find((x) => x.id === o.orgId);
const told = (u, re) => h.M.Notification.countDocuments({ userId: u._id, message: re });

// First in this file: the earlier index is replaced when the first renewal starts.
test("two branches renew at the same time, each once, also in a database with the earlier index", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const o = await h.approvedOrg(admin);
  const A = String(o.branch._id);
  const B = String((await b.secondBranch(o.org, o.branch))._id);
  await Promise.all([expire(A, 5), expire(B, 5)]);
  const Request = require("../models/organizationRequestModel");
  await Request.collection.createIndex({ organizationId: 1, type: 1 }, { unique: true, partialFilterExpression: { open: true } });

  const start = (branchId, number) => h.call(o.user, "POST", W(o.orgId, "/requests/licence-renewal"), { branchId, number, issueDate: h.day(-1), expiryDate: h.day(300) });
  const both = await Promise.all([start(A, "REN-A"), start(A, "REN-A"), start(B, "REN-B")]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 201, 409]);
  assert.equal(both.find((r) => r.status === 409).body.code, "ALREADY_OPEN");
  assert.ok(!(await Request.collection.indexExists("organizationId_1_type_1")));
  const requests = both.filter((r) => r.status === 201).map((r) => r.body.request);
  const of = (branchId) => requests.find((r) => r.branchId === branchId).id;

  const alerts = async () => ok(await h.call(o.user, "GET", W(o.orgId, "/dashboard"))).dashboard.alerts;
  assert.deepEqual((await alerts()).filter((a) => a.code === "RENEWAL_NOT_SENT").map((a) => [a.branchId, a.data.requestId]).sort(), [[A, of(A)], [B, of(B)]].sort());

  // One is approved; the other stays open and its branch keeps its own dates.
  ok(await h.call(o.user, "PUT", `/organizations/requests/${of(A)}/files/licence`, h.fileForm(h.PDF, "application/pdf")));
  ok(await h.call(o.user, "POST", `/organizations/requests/${of(A)}/submit`, {}));
  ok(await h.call(admin, "POST", `/admin/organization-requests/${of(A)}/approve`, { method: "pbta_website", documentMatches: true }));
  assert.deepEqual((await alerts()).filter((a) => a.code === "LICENCE_EXPIRING").map((a) => [a.branchId, a.data.renewalOpen]), [[B, true]]);
  assert.equal((await h.M.Branch.findById(A).lean()).licence.number, "REN-A");
  assert.equal((await h.M.Branch.findById(B).lean()).licence.expiryDate, h.day(5));

  // The other kinds stay at one per organization.
  const transfer = { type: "ownership_transfer", organizationId: o.org._id };
  await Request.create(transfer);
  await assert.rejects(Request.create(transfer), /E11000/);
});

test("an expired licence stops its own branch only; the team is told once before and once when it happens", async (t) => {
  if (h.skip(t)) return;
  const o = await h.approvedOrg(await h.makeAdmin());
  const A = String(o.branch._id);
  const B = String((await b.secondBranch(o.org, o.branch))._id);
  for (const id of [A, B]) await b.stock(o.user, o.orgId, id, { units: 4 });
  const managerA = await b.member(o.orgId, "manager", [A]);
  const managerB = await b.member(o.orgId, "manager", [B]);
  const person = await h.makeUser();
  const send = (branchId, bloodGroup = "O+") => h.call(person, "POST", "/blood-requests", { branchId, bloodGroup, component: "red_cells", units: 1, urgency: "urgent", contactName: "Bilal", contactPhone: "0300 1234567", consent: true }, { "idempotency-key": b.key() });
  const waiting = ok(await send(B, "A+"), 201).request.id;
  const held = ok(await send(B), 201).request.id;
  ok(await h.call(o.user, "POST", W(o.orgId, `/blood-requests/${held}/hold`), {}, { "idempotency-key": b.key() }));

  await expire(B, 10);
  await Promise.all([review().runLicenceExpiry(), review().runLicenceExpiry()]);
  await review().runLicenceExpiry();
  assert.deepEqual([await told(o.user, /expires on/), await told(managerB, /expires on/), await told(managerA, /expires on/)], [1, 1, 0]);

  await expire(B, 0);
  await review().runLicenceExpiry();
  await review().runLicenceExpiry();
  assert.deepEqual([await told(o.user, /expired on/), await told(managerB, /expired on/), await told(managerA, /expired on/)], [1, 1, 0]);
  const M = require("../models/bloodBankRequestModel");
  assert.equal((await M.findById(waiting).lean()).open, false, "nobody waits for a branch that can't answer");
  assert.equal((await M.findById(held).lean()).open, true, "held blood can still be collected");
  assert.equal((await h.M.Organization.findById(o.orgId).lean()).status, "verified");
  assert.equal((await mine(o)).standing, "active");
  assert.equal((await send(B)).body.code, "BANK_NOT_SERVING");
  ok(await send(A), 201);
  await b.agrees(B);
});

test("every licence expired: its own status everywhere, not a suspension; an approved renewal ends it", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const o = await h.approvedOrg(admin);
  const row = async (tab) => ok(await h.call(admin, "GET", `/admin/organization-applications?tab=${tab}`));
  await expire(o.branch._id, -1);
  await review().runLicenceExpiry();
  const ws = await mine(o);
  assert.deepEqual([ws.status, ws.suspension, ws.standing], ["verified", null, "licence_expired"]);
  assert.equal(ok(await h.call(o.user, "GET", W(o.orgId, "/dashboard"))).dashboard.organization.standing, "licence_expired");
  const tab = await row("licence_expired");
  assert.equal(tab.counts.licence_expired, 1);
  assert.deepEqual(tab.items.map((x) => [x.id, x.standing]), [[o.app.id, "licence_expired"]]);
  assert.equal((await row("suspended")).items.length, 0);
  const page = ok(await h.call(admin, "GET", `/admin/organization-oversight/${o.orgId}`));
  assert.equal(page.organization.standing, "licence_expired");
  assert.equal(ok(await h.call(admin, "GET", "/admin/organization-oversight")).items.find((x) => x.id === o.orgId).standing, "licence_expired");
  assert.ok(!(await h.publicBankIds()).includes(String(o.listing._id)));

  const R = (id, rest) => `/organizations/requests/${id}${rest}`;
  const r = ok(await h.call(o.user, "POST", W(o.orgId, "/requests/licence-renewal"), { number: "REN-9", issueDate: h.day(-1), expiryDate: h.day(300) }), 201).request;
  ok(await h.call(o.user, "PUT", R(r.id, "/files/licence"), h.fileForm(h.PDF, "application/pdf")));
  ok(await h.call(o.user, "POST", R(r.id, "/submit"), {}));
  ok(await h.call(admin, "POST", `/admin/organization-requests/${r.id}/approve`, { method: "pbta_website", documentMatches: true }));
  assert.equal((await mine(o)).standing, "active");
  assert.ok((await h.publicBankIds()).includes(String(o.listing._id)));
  assert.equal((await row("licence_expired")).items.length, 0);
});

test("a suspension by an admin stays a suspension; one valid branch licence is enough to lift it", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const o = await h.approvedOrg(admin);
  const B = (await b.secondBranch(o.org, o.branch))._id;
  await expire(o.branch._id, -1);
  ok(await h.call(admin, "POST", h.A(o.app.id, "/suspend"), { reason: "Complaint under investigation" }));
  assert.equal((await mine(o)).standing, "suspended");
  await expire(B, -1);
  const other = await h.makeAdmin();
  assert.equal((await h.call(other, "POST", h.A(o.app.id, "/reinstate"), {})).body.code, "LICENCE_EXPIRED");
  await expire(B, 100);
  ok(await h.call(other, "POST", h.A(o.app.id, "/reinstate"), {}));
  assert.equal((await mine(o)).standing, "active");
});

test("for hospitals and ambulances, an expired licence still suspends the organization", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const service = await h.approvedOrg(admin, { type: "ambulance" });
  await expire(service.branch._id, -1);
  await review().runLicenceExpiry();
  assert.equal((await h.M.Organization.findById(service.orgId).lean()).suspension.code, "licence_expired");
});
