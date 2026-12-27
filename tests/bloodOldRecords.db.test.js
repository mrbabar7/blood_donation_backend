// Blood banks approved on the form used before the current registration: their records stay,
// but nothing in the Blood Bank service uses or shows them.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bloodold" });
const b = require("./helpers/bloodBank")(h);
const cache = require("../utils/ttlCache");

const ok = (r, status = 200) => {
  assert.equal(r.status, status, JSON.stringify(r.body));
  return r.body;
};
const same = (a, c) => String(a) === String(c);

/** An approved bank whose application is from before the current form. */
async function oldBank(admin, over = {}) {
  const s = await h.approvedOrg(admin, over);
  await h.M.Application.updateOne({ _id: s.app.id }, { $unset: { form: 1 } });
  cache.clear();
  return s;
}
const snapshot = async (s) => JSON.stringify([
  await h.M.Application.findById(s.app.id).lean(), await h.M.Organization.findById(s.orgId).lean(), await h.M.Branch.findById(s.branch._id).lean(),
  await h.M.BloodBank.findById(s.listing._id).lean(), await h.M.Membership.find({ organizationId: s.orgId }).lean(),
]);
const ask = (branchId) => ({ branchId: String(branchId), bloodGroup: "O+", component: "red_cells", units: 1, urgency: "urgent", contactName: "A", contactPhone: "03001234567", consent: true });

test("an old blood bank is not listed, counted, opened or asked for blood; a new one is", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const old = await oldBank(admin);
  const now = await h.approvedOrg(admin);
  const before = await snapshot(old);
  const { mayServe, requireServing } = require("../services/bloodBank/serving");

  const listed = await h.publicBankIds();
  assert.ok(!listed.includes(String(old.listing._id)));
  assert.ok(listed.includes(String(now.listing._id)));
  assert.equal((await h.call(null, "GET", `/forms/bloodbanks/${old.listing._id}`)).status, 404);
  ok(await h.call(null, "GET", `/forms/bloodbanks/${now.listing._id}`));
  assert.equal(await h.M.BloodBank.countDocuments(await require("../services/bloodBank/oldRecords").publicFilter()), 1);

  assert.equal(await mayServe(old.org, old.branch, Date.now()), false);
  assert.equal(await mayServe(now.org, now.branch, Date.now()), true);
  await assert.rejects(requireServing(old.branch._id, Date.now()), { status: 404 });
  const person = await h.makeUser();
  const r = await h.call(person, "POST", "/blood-requests", ask(old.branch._id), { "idempotency-key": b.key() });
  assert.equal(r.status, 404, JSON.stringify(r.body));
  assert.equal(await h.M.BloodRequest.countDocuments({ organizationId: old.org._id }), 0);
  assert.equal(await snapshot(old), before);
});

test("its owner sees no workplace, application or invitation from it, and can't open it", async (t) => {
  if (h.skip(t)) return;
  const old = await oldBank(await h.makeAdmin());
  assert.deepEqual(ok(await h.call(old.user, "GET", "/organizations/workspace")).organizations, []);
  assert.deepEqual(ok(await h.call(old.user, "GET", "/organizations/applications")).applications, []);
  assert.equal((await h.call(old.user, "GET", `/organizations/applications/${old.app.id}`)).status, 404);
  assert.equal((await b.get(old.user, old.orgId)).status, 404);
  assert.equal((await h.call(old.user, "GET", `/organizations/workspace/${old.orgId}/dashboard`)).status, 404);
  const invited = await h.makeUser();
  await h.M.Invitation.create({ organizationId: old.orgId, targetUserId: invited._id, invitedBy: old.user._id, role: "front_desk", status: "pending", expiresAt: new Date(Date.now() + 86400e3) });
  assert.deepEqual(ok(await h.call(invited, "GET", "/organizations/invitations")).invitations, []);
});

test("Admin lists and counts leave it out", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin("platform_admin");
  const list = async () => ok(await h.call(admin, "GET", "/admin/organization-applications?tab=all&limit=100"));
  const s = await h.approvedOrg(admin);
  const has = (r) => r.items.some((a) => same(a.id, s.app.id));
  const first = await list();
  assert.ok(has(first));
  const orgsBefore = ok(await h.call(admin, "GET", "/admin/organization-oversight?limit=100"));
  assert.ok(JSON.stringify(orgsBefore).includes(s.orgId));

  await h.M.Application.updateOne({ _id: s.app.id }, { $unset: { form: 1 } });
  cache.clear();
  const later = await list();
  assert.ok(!has(later));
  assert.equal(later.counts.approved, first.counts.approved - 1);
  assert.equal((await h.call(admin, "GET", h.A(s.app.id))).status, 404);
  assert.ok(!JSON.stringify(ok(await h.call(admin, "GET", "/admin/organization-oversight?limit=100"))).includes(s.orgId));
});

test("the same organization can register again with the same registration and licence numbers", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const sections = h.sections();
  const over = { organization: { registrationNumber: sections.organization.registrationNumber }, licence: { number: sections.licence.number }, branch: { fullAddress: "7 Same Road" } };
  const old = await oldBank(admin, over);
  // Any other organization's numbers stay protected.
  const other = await h.approvedOrg(admin);

  const again = await h.approvedOrg(admin, over, old.user);
  assert.notEqual(again.orgId, old.orgId);
  assert.ok((await h.publicBankIds()).includes(String(again.listing._id)));
  const [org, branch] = [await h.M.Organization.findById(old.orgId).lean(), await h.M.Branch.findById(old.branch._id).lean()];
  assert.equal(org.status, "verified"); // the old record itself is unchanged
  assert.equal(org.registrationKey, old.org.registrationKey);
  assert.equal(branch.licence.key, old.branch.licence.key);
  assert.equal((await h.M.Organization.findById(other.orgId).lean()).dedupeActive, true);

  const user = await h.makeUser();
  const copy = await h.readyApp(user, over);
  const r = await h.call(user, "POST", `/organizations/applications/${copy.id}/submit`, { declarationAccepted: true, revision: copy.revision });
  assert.equal(r.status, 409, JSON.stringify(r.body));
});

test("hospitals and ambulance services keep working on the shared form", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  for (const type of ["ambulance", "hospital"]) {
    const s = await h.approvedOrg(admin, { type });
    cache.clear();
    const { organizations } = ok(await h.call(s.user, "GET", "/organizations/workspace"));
    assert.equal(organizations.length, 1);
    assert.equal(organizations[0].branches[0].role, "owner");
    assert.equal(organizations[0].branches[0].waiting, null);
  }
});

test("a workplace lists only the person's branches, with role, pause and waiting requests", async (t) => {
  if (h.skip(t)) return;
  const s = await h.approvedOrg(await h.makeAdmin());
  const second = await b.secondBranch(s.org, s.branch);
  const person = await h.makeUser();
  await h.bloodRequest(s, person);
  await h.bloodRequest(s, person, { component: "platelets", status: "needs_info" }); // waits for the person, not the bank
  await h.M.Branch.updateOne({ _id: second._id }, { $set: { "pauses.owner": { at: new Date(), by: s.user._id, reason: "Power cut" } } });
  const branchesOf = async (u) => ok(await h.call(u, "GET", "/organizations/workspace")).organizations[0].branches;

  const owner = await branchesOf(s.user);
  assert.deepEqual(owner.map((x) => [x.id, x.role, x.pausedBy, x.waiting]), [[String(s.branch._id), "owner", "", 1], [String(second._id), "owner", "owner", 0]]);
  const desk = await branchesOf(await b.member(s.orgId, "front_desk", [second._id]));
  assert.deepEqual(desk.map((x) => [x.id, x.role]), [[String(second._id), "front_desk"]]);
});

test("today's list counts what was collected and declined since midnight in Pakistan", async (t) => {
  if (h.skip(t)) return;
  const s = await h.approvedOrg(await h.makeAdmin());
  const person = await h.makeUser();
  const closed = (status, closedAt, component) => h.bloodRequest(s, person, { status, open: false, closedAt, component });
  await closed("collected", new Date(), "red_cells");
  await closed("not_provided", new Date(), "platelets");
  await closed("collected", new Date(Date.now() - 2 * 86400e3), "whole_blood");
  const r = ok(await h.call(s.user, "GET", `/organizations/workspace/${s.orgId}/blood-requests`));
  assert.deepEqual(r.today, { collected: 1, declined: 1 });
});
