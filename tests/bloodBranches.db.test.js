// Branch by branch, on a real MongoDB replica set and through the real routes: a different
// role at each branch, pausing one branch, finishing held blood while a bank may not serve,
// and memberships after an account is deleted.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bloodbranches", replicaSet: true });
const b = require("./helpers/bloodBank")(h);

const W = (orgId, rest) => `/organizations/workspace/${orgId}${rest}`;
const post = (who, url, body = {}) => h.call(who, "POST", url, body, { "idempotency-key": b.key() });
const ok = (r, status = 200) => {
  assert.equal(r.status, status, JSON.stringify(r.body));
  return r.body;
};
const refused = (r, status, code) => assert.deepEqual([r.status, r.body.code], [status, code], JSON.stringify(r.body));

/** A bank with two branches, 6 cleared bags at each, and someone who needs blood. */
async function setup() {
  const admin = await h.makeAdmin();
  const o = await h.approvedOrg(admin);
  const A = String(o.branch._id);
  const second = await b.secondBranch(o.org, o.branch);
  const B = String(second._id);
  for (const id of [A, B]) await b.stock(o.user, o.orgId, id, { units: 6 });
  const x = { ...o, admin, owner: o.user, A, B, person: await h.makeUser() };
  x.send = async (branchId, over = {}, who = x.person) =>
    ok(await post(who, "/blood-requests", { branchId, bloodGroup: "O+", component: "red_cells", units: 2, urgency: "urgent", contactName: "Bilal", contactPhone: "0300 1234567", consent: true, ...over }), 201).request.id;
  x.step = (who, id, name, body) => post(who, W(o.orgId, `/blood-requests/${id}/${name}`), body);
  x.held = async (branchId, over, who) => {
    const id = await x.send(branchId, over, who);
    ok(await x.step(x.owner, id, "hold"));
    return id;
  };
  x.code = async (id) => (await require("../models/bloodBankRequestModel").findById(id).lean()).code;
  x.status = async (id) => (await require("../models/bloodBankRequestModel").findById(id).lean()).status;
  x.roles = (rows) => rows.map(([branchId, role]) => ({ branchId, role }));
  /** Joins the team the real way: invited, then accepted. */
  x.join = async (access, by = x.owner) => {
    const u = await h.makeUser();
    const inv = ok(await h.call(by, "POST", W(o.orgId, "/team/invitations"), { contact: u.email, ...access }), 201);
    const id = (inv.invitation || inv).id;
    ok(await h.call(u, "POST", `/organizations/invitations/${id}/accept`));
    u.membership = await h.M.Membership.findOne({ userId: u._id, organizationId: o.orgId }).lean();
    return u;
  };
  return x;
}

test("a role per branch: each branch follows its own role, everywhere", async (t) => {
  if (h.skip(t)) return;
  const x = await setup();
  const u = await x.join({ branchRoles: x.roles([[x.A, "front_desk"], [x.B, "inventory_officer"]]) });
  assert.equal(u.membership.role, "front_desk");
  assert.deepEqual(u.membership.branchIds.map(String).sort(), [x.A, x.B].sort());

  // Stock may be changed at B only.
  assert.equal((await b.post(u, x.orgId, "/batches", b.bags(x.B))).status, 201);
  refused(await b.post(u, x.orgId, "/batches", b.bags(x.A)), 403, "NOT_ALLOWED");
  const stock = ok(await b.get(u, x.orgId));
  assert.deepEqual(Object.fromEntries(stock.branches.map((r) => [r.id, r.canUpdate])), { [x.A]: false, [x.B]: true });
  const batchA = await b.models().Batch.findOne({ branchId: x.A }).lean();
  refused(await b.post(u, x.orgId, `/batches/${batchA._id}/discard`, { units: 1, reason: "damaged" }), 403, "NOT_ALLOWED");
  const batchB = await b.models().Batch.findOne({ branchId: x.B }).lean();
  refused(await b.post(u, x.orgId, `/batches/${batchB._id}/transfer`, { units: 1, toBranchId: x.A }), 403, "NOT_ALLOWED");

  // Requests may be answered at A only, and only there is the person's phone shown.
  const [ra, rb] = [await x.send(x.A), await x.send(x.B)];
  const list = ok(await h.call(u, "GET", W(x.orgId, "/blood-requests"))).items;
  const row = (id) => list.find((r) => r.id === id);
  assert.equal(row(ra).contactPhone, "0300 1234567");
  assert.ok(row(ra).actions.includes("hold"));
  assert.equal(row(rb).contactPhone, undefined);
  assert.deepEqual(row(rb).actions, []);
  assert.equal(ok(await h.call(u, "GET", W(x.orgId, `/blood-requests/${rb}`))).request.contactPhone, undefined);
  ok(await x.step(u, ra, "hold"));
  refused(await x.step(u, rb, "hold"), 403, "NOT_ALLOWED");
  refused(await h.call(u, "GET", W(x.orgId, `/blood-requests/${rb}/bags`)), 403, "NOT_ALLOWED");

  // Alerts and chat follow the same rule.
  const told = (id) => h.notes.filter((n) => String(n.userId) === String(u._id) && n.data && n.data.bloodRequestId === id).length;
  await require("../services/bloodBank/alerts").settled();
  assert.ok(told(ra) > 0);
  assert.equal(told(rb), 0);
  const chat = (who, id) => h.call(who, "POST", "/conversations/open", { kind: "bloodbank_request", refId: id });
  assert.deepEqual([(await chat(u, ra)).status, (await chat(u, rb)).status], [200, 404]);
  for (const id of [ra, rb]) {
    const c = ok(await chat(x.person, id));
    ok(await h.call(x.person, "POST", `/conversations/${(c.conversation || c).id}/messages`, { clientId: `client-${id}`, type: "text", text: "Hello" }), 201);
  }
  const inbox = async (who, rest = "") => ok(await h.call(who, "GET", `/conversations/organization/${x.orgId}${rest}`)).items.length;
  assert.deepEqual([await inbox(u), await inbox(u, `?branchId=${x.B}`), await inbox(x.owner)], [1, 0, 2]);

  // Nothing a manager does.
  refused(await h.call(u, "POST", W(x.orgId, "/team/invitations"), { contact: "x@y.z", role: "front_desk" }), 403, "NOT_ALLOWED");
  refused(await h.call(u, "PUT", W(x.orgId, `/blood-requests/settings?branchId=${x.A}`), { values: {} }), 403, "NOT_ALLOWED");
  const mine = ok(await h.call(u, "GET", "/organizations/workspace")).organizations.find((r) => r.id === x.orgId);
  assert.ok(!mine.permissions.includes("inventory.update"));
  assert.ok(mine.branchRoles.find((r) => r.branchId === x.B).permissions.includes("inventory.update"));
  for (const id of [x.A, x.B]) await b.agrees(id);
});

test("a manager at one branch manages that branch only", async (t) => {
  if (h.skip(t)) return;
  const x = await setup();
  const m = await x.join({ branchRoles: x.roles([[x.A, "manager"], [x.B, "front_desk"]]) });
  assert.equal(m.membership.role, "front_desk", "the least role is stored, so older code can't give too much");
  const team = (body) => h.call(m, "POST", W(x.orgId, "/team/invitations"), body);
  const [p1, p2] = [await h.makeUser(), await h.makeUser()];
  refused(await team({ contact: p1.email, role: "front_desk", branchIds: [x.B] }), 403, "NOT_YOUR_BRANCH");
  refused(await team({ contact: p1.email, role: "front_desk" }), 403, "NOT_YOUR_BRANCH");
  refused(await team({ contact: p1.email, role: "manager", branchIds: [x.A] }), 403, "NOT_ALLOWED");
  refused(await team({ contact: p1.email, branchRoles: x.roles([[x.A, "front_desk"], [x.B, "inventory_officer"]]) }), 403, "NOT_YOUR_BRANCH");
  refused(await team({ contact: p1.email, branchRoles: x.roles([[x.A, "owner"]]) }), 403, "NOT_ALLOWED");
  ok(await team({ contact: p2.email, role: "front_desk", branchIds: [x.A] }), 201);

  const both = await x.join({ branchRoles: x.roles([[x.A, "front_desk"], [x.B, "inventory_officer"]]) });
  const onlyA = await x.join({ role: "inventory_officer", branchIds: [x.A] });
  const rows = ok(await h.call(m, "GET", W(x.orgId, "/team"))).members;
  const edit = (u) => rows.find((r) => r.userId === String(u._id)).canEdit;
  assert.deepEqual([edit(both), edit(onlyA), edit(m), edit(x.owner)], [false, true, false, false]);
  const put = (who, u, body) => h.call(who, "PUT", W(x.orgId, `/team/members/${u.membership._id}`), body);
  refused(await put(m, both, { role: "front_desk", branchIds: [x.A] }), 403, "NOT_ALLOWED");
  refused(await put(m, onlyA, { branchRoles: x.roles([[x.A, "manager"]]) }), 403, "NOT_ALLOWED");
  refused(await put(m, m, { role: "manager" }), 403, "NOT_ALLOWED");
  refused(await h.call(m, "DELETE", W(x.orgId, `/team/members/${both.membership._id}`)), 403, "NOT_ALLOWED");

  // Branch details, times, licences.
  assert.deepEqual(ok(await h.call(m, "GET", W(x.orgId, "/branches"))).branches.map((r) => [r.id, r.canEdit, r.canPause]).sort(), [[x.A, true, false], [x.B, false, false]].sort());
  refused(await h.call(m, "PUT", W(x.orgId, `/branches/${x.B}`), { phone: "042 1234567" }), 403, "NOT_ALLOWED");
  refused(await h.call(m, "POST", W(x.orgId, "/requests/licence-renewal"), { branchId: x.B }), 403, "NOT_YOUR_BRANCH");

  // A manager somewhere else can still be managed by the owner only.
  const other = await x.join({ branchRoles: x.roles([[x.A, "front_desk"], [x.B, "manager"]]) });
  refused(await put(m, other, { role: "front_desk", branchIds: [x.A] }), 403, "NOT_ALLOWED");
  const saved = ok(await put(x.owner, other, { branchRoles: x.roles([[x.A, "front_desk"], [x.B, "front_desk"]]) }));
  const stored = await h.M.Membership.findById(other.membership._id).lean();
  assert.deepEqual([stored.role, stored.branchRoles, stored.branchIds.length], ["front_desk", [], 2], JSON.stringify(saved));
});

test("roles per branch: wrong input, other services, the switch, and ownership", async (t) => {
  if (h.skip(t)) return;
  const x = await setup();
  const p = await h.makeUser();
  const invite = (body, orgId = x.orgId, by = x.owner) => h.call(by, "POST", W(orgId, "/team/invitations"), { contact: p.email, ...body });
  const strange = String(new (require("mongoose").Types.ObjectId)());
  assert.equal((await invite({ branchRoles: x.roles([[x.A, "front_desk"], [x.A, "manager"]]) })).status, 400);
  assert.equal((await invite({ branchRoles: x.roles([[strange, "front_desk"]]) })).status, 400);
  assert.equal((await invite({ branchRoles: [null] })).status, 403);
  assert.equal((await invite({ branchRoles: x.roles([[x.A, "driver"]]) })).status, 403);
  const elsewhere = await h.approvedOrg(await h.makeAdmin());
  assert.equal((await invite({ branchRoles: x.roles([[String(elsewhere.branch._id), "front_desk"]]) })).status, 400);

  const amb = await h.approvedOrg(await h.makeAdmin(), { type: "ambulance" });
  assert.equal((await invite({ branchRoles: [{ branchId: String(amb.branch._id), role: "driver" }] }, amb.orgId, amb.user)).status, 400);
  assert.equal((await h.call(amb.user, "POST", W(amb.orgId, `/branches/${amb.branch._id}/pause`), { reason: "Power cut" })).status, 404);

  process.env.NEW_BLOOD_BANK = "";
  try {
    assert.equal((await invite({ branchRoles: x.roles([[x.A, "front_desk"], [x.B, "manager"]]) })).status, 400);
    assert.equal((await h.call(x.owner, "POST", W(x.orgId, `/branches/${x.A}/pause`), { reason: "Power cut" })).status, 404);
    assert.equal((await h.call(x.admin, "POST", `/admin/organization-oversight/${x.orgId}/branches/${x.A}/pause`, { reason: "Under inspection" })).status, 404);
  } finally {
    process.env.NEW_BLOOD_BANK = "on";
  }

  // Access changes at once, and nothing of the old roles is left after a person comes back.
  const u = await x.join({ branchRoles: x.roles([[x.A, "manager"], [x.B, "inventory_officer"]]) });
  ok(await h.call(x.owner, "DELETE", W(x.orgId, `/team/members/${u.membership._id}`)));
  assert.equal((await b.get(u, x.orgId)).status, 404);
  const again = ok(await h.call(x.owner, "POST", W(x.orgId, "/team/invitations"), { contact: u.email, role: "front_desk", branchIds: [x.B] }), 201);
  ok(await h.call(u, "POST", `/organizations/invitations/${(again.invitation || again).id}/accept`));
  refused(await b.post(u, x.orgId, "/batches", b.bags(x.B)), 403, "NOT_ALLOWED");
  assert.deepEqual((await h.M.Membership.findById(u.membership._id).lean()).branchRoles, []);
});

test("the owner pauses a branch: new requests stop, held blood can be collected, the other branch goes on", async (t) => {
  if (h.skip(t)) return;
  const x = await setup();
  const manager = await x.join({ role: "manager" });
  const desk = await x.join({ role: "front_desk", branchIds: [x.A] });
  const reserved = await x.held(x.A);
  const waiting = await x.send(x.A, { bloodGroup: "A+" });
  const other = await x.send(x.B);
  const url = (id, what) => W(x.orgId, `/branches/${id}/${what}`);
  refused(await h.call(manager, "POST", url(x.A, "pause"), { reason: "Power cut" }), 403, "NOT_ALLOWED");
  refused(await h.call(desk, "POST", url(x.A, "pause"), { reason: "Power cut" }), 403, "NOT_ALLOWED");
  assert.equal((await h.call(x.owner, "POST", url(x.A, "pause"), { reason: "x" })).status, 400);
  const r = ok(await h.call(x.owner, "POST", url(x.A, "pause"), { reason: "Power cut" }));
  assert.deepEqual([r.requestsClosed, r.branch.paused, r.branch.pausedByOwner.reason], [1, true, "Power cut"]);
  refused(await h.call(x.owner, "POST", url(x.A, "pause"), { reason: "Power cut" }), 409, "ALREADY_PAUSED");

  assert.deepEqual([await x.status(waiting), await x.status(reserved), await x.status(other)], ["not_provided", "held", "sent"]);
  const listing = String(x.listing._id);
  assert.ok(!(await h.publicBankIds()).includes(listing), "a paused branch isn't shown to the public");
  refused(await post(x.person, "/blood-requests", { branchId: x.A, bloodGroup: "B+", component: "red_cells", units: 1, urgency: "urgent", contactPhone: "0300 1234567", consent: true }), 409, "BANK_NOT_SERVING");

  // Finishing goes on, but no new bag is promised.
  const free = await b.models().Unit.findOne({ branchId: x.A, state: "free" }).lean();
  refused(await x.step(desk, reserved, "bags", { addUnits: 0, addUnitIds: [String(free._id)], removeUnitIds: [String((await b.models().Unit.findOne({ branchId: x.A, state: "held" }).lean())._id)], reason: "damaged", removeTo: "discarded" }), 409, "BANK_NOT_SERVING");
  ok(await x.step(desk, reserved, "ready"));
  ok(await x.step(desk, reserved, "handover", { code: await x.code(reserved) }));
  assert.equal((await b.post(x.owner, x.orgId, "/batches", b.bags(x.A))).status, 201, "stock work goes on");

  const list = ok(await h.call(x.owner, "GET", W(x.orgId, "/branches"))).branches;
  assert.deepEqual(list.map((r2) => [r2.id === x.A, r2.canPause, r2.canResume]).sort(), [[false, true, false], [true, false, true]]);
  ok(await h.call(x.owner, "POST", url(x.A, "resume")));
  refused(await h.call(x.owner, "POST", url(x.A, "resume")), 409, "NOT_PAUSED");
  assert.ok((await h.publicBankIds()).includes(listing));
  await x.send(x.A, { bloodGroup: "B+" });
  for (const id of [x.A, x.B]) await b.agrees(id);
});

test("the platform's pause: only another admin lifts it, and it can stop collections", async (t) => {
  if (h.skip(t)) return;
  const x = await setup();
  const [first, second, viewer] = [await h.makeAdmin(), await h.makeAdmin(), await h.makeAdmin("moderator")];
  const url = (what, orgId = x.orgId) => `/admin/organization-oversight/${orgId}/branches/${x.A}/${what}`;
  const strangerOrg = await h.approvedOrg(await h.makeAdmin());
  assert.equal((await h.call(viewer, "POST", url("pause"), { reason: "Fridge problem reported" })).status, 403);
  assert.equal((await h.call(x.owner, "POST", url("pause"), { reason: "Fridge problem reported" })).status, 401);
  assert.equal((await h.call(first, "POST", url("pause", strangerOrg.orgId), { reason: "Fridge problem reported" })).status, 404);
  assert.equal((await h.call(first, "POST", url("pause"), { reason: "short" })).status, 400);

  const reserved = await x.held(x.A);
  const untouched = await x.held(x.B, { bloodGroup: "O+" });
  ok(await h.call(x.owner, "POST", W(x.orgId, `/branches/${x.A}/pause`), { reason: "Power cut" }));
  assert.equal(await x.status(reserved), "held");
  const r = ok(await h.call(first, "POST", url("pause"), { reason: "Fridge problem reported", stopCollections: true }));
  assert.equal(r.requestsClosed, 1);
  assert.deepEqual([await x.status(reserved), await x.status(untouched)], ["not_provided", "held"]);
  assert.deepEqual(await b.states({ branchId: x.A }), { free: 6 }, "the held bags went back in the same step");
  assert.ok(h.audits.some((a) => /Paused the branch .* and stopped collections/.test(a.action)));

  // Lifting one pause leaves the other in force.
  ok(await h.call(x.owner, "POST", W(x.orgId, `/branches/${x.A}/resume`)));
  refused(await h.call(x.owner, "POST", W(x.orgId, `/branches/${x.A}/resume`)), 409, "NOT_PAUSED");
  refused(await post(x.person, "/blood-requests", { branchId: x.A, bloodGroup: "B+", component: "red_cells", units: 1, urgency: "urgent", contactPhone: "0300 1234567", consent: true }), 409, "BANK_NOT_SERVING");
  refused(await h.call(first, "POST", url("resume")), 403, "SAME_ADMIN");
  assert.equal(ok(await h.call(second, "POST", url("resume"))).paused, false);
  await x.send(x.A, { bloodGroup: "B+" });
  for (const id of [x.A, x.B]) await b.agrees(id);
});

test("a suspended bank finishes held blood and starts nothing new", async (t) => {
  if (h.skip(t)) return;
  const x = await setup();
  const desk = await x.join({ role: "front_desk" });
  const officer = await x.join({ role: "inventory_officer" });
  const [give, drop, reduce] = [await x.held(x.A), await x.held(x.A, {}, await h.makeUser()), await x.held(x.B)];
  const waiting = await x.send(x.A, { bloodGroup: "A+" });
  ok(await h.call(x.admin, "POST", h.A(x.app.id, "/suspend"), { reason: "Documents are being checked" }));
  assert.equal(await x.status(waiting), "not_provided");

  const seen = ok(await h.call(desk, "GET", W(x.orgId, `/blood-requests/${give}`))).request;
  assert.deepEqual(seen.actions.sort(), ["change", "decline", "ready"]);
  refused(await x.step(desk, give, "extend", { minutes: 600 }), 423, "ORGANIZATION_SUSPENDED");
  refused(await b.post(x.owner, x.orgId, "/batches", b.bags(x.A)), 423, "ORGANIZATION_SUSPENDED");
  refused(await x.step(officer, give, "ready"), 403, "NOT_ALLOWED");
  ok(await x.step(desk, give, "ready"));
  ok(await x.step(desk, give, "handover", { code: await x.code(give) }));
  ok(await x.step(desk, drop, "decline", { reason: "bag_problem" }));
  const bag = await b.models().Unit.findOne({ branchId: x.B, state: "held" }).lean();
  ok(await x.step(desk, reduce, "bags", { removeUnitIds: [String(bag._id)], removeTo: "discarded", reason: "damaged" }));
  refused(await x.step(desk, reduce, "bags", { addUnits: 1 }), 409, "BANK_NOT_SERVING");
  assert.deepEqual([await x.status(give), await x.status(drop)], ["collected", "not_provided"]);
  for (const id of [x.A, x.B]) await b.agrees(id);
});

test("a suspension that stops collections: held blood goes back, and nothing slips through", async (t) => {
  if (h.skip(t)) return;
  const x = await setup();
  const ids = [await x.held(x.A), await x.held(x.B)];
  ok(await h.call(x.admin, "POST", h.A(x.app.id, "/suspend"), { reason: "Unsafe storage was reported", stopCollections: true }));
  for (const id of ids) assert.equal(await x.status(id), "not_provided");
  assert.deepEqual(await b.states({ organizationId: x.orgId }), { free: 12 });

  // A hold that was being saved at the same moment: refused at the counter, then closed by the job.
  ok(await h.call(await h.makeAdmin(), "POST", h.A(x.app.id, "/reinstate"), {}));
  const late = await x.held(x.A);
  ok(await x.step(x.owner, late, "ready"));
  await h.M.Organization.updateOne({ _id: x.orgId }, { $set: { status: "suspended", suspension: { reason: "Unsafe", code: "admin", at: new Date(), stopCollections: true } } });
  refused(await x.step(x.owner, late, "handover", { code: await x.code(late) }), 423, "COLLECTIONS_STOPPED");
  assert.deepEqual(ok(await h.call(x.owner, "GET", W(x.orgId, `/blood-requests/${late}`))).request.actions, []);
  assert.equal(await require("../services/bloodBank/requests").runDue(), 1);
  assert.equal(await x.status(late), "not_provided");
  for (const id of [x.A, x.B]) await b.agrees(id);
});

test("handover against a suspension that stops collections: exactly one happens", async (t) => {
  if (h.skip(t)) return;
  const x = await setup();
  const hooks = require("../services/organizations/typeHooks");
  const seen = new Set();
  for (let i = 0; i < 12; i += 1) {
    const id = await x.held(x.A, { units: 1 }, await h.makeUser());
    ok(await x.step(x.owner, id, "ready"));
    const code = await x.code(id);
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const [r] = await Promise.all([x.step(x.owner, id, "handover", { code }), wait(i * 4).then(() => hooks.closeForBranch(x.org, x.A, "test", { held: true }))]);
    const status = await x.status(id);
    assert.equal(status, r.status === 200 ? "collected" : "not_provided", JSON.stringify(r.body));
    seen.add(status);
    if (status === "collected") await b.stock(x.owner, x.orgId, x.A, { units: 1 });
  }
  assert.equal(seen.size, 2, "both orders were tried");
  await b.agrees(x.A);
});

test("deleting an account ends its memberships and applications, whichever way it is deleted", async (t) => {
  if (h.skip(t)) return;
  const x = await setup();
  const lifecycle = require("../controllers/requestLifecycleController");
  const real = lifecycle.closeAccountForUser;
  lifecycle.closeAccountForUser = async () => ({ ok: true });
  const res = () => ({ code: 200, status(c) { this.code = c; return this; }, json(d) { this.body = d; return this; }, clearCookie() {} });
  try {
    const staff = await x.join({ branchRoles: x.roles([[x.A, "manager"], [x.B, "front_desk"]]) });
    const draft = await h.readyApp(staff);
    const DataRequest = require("../models/dataRequestModel");
    const request = await DataRequest.create({ userId: staff._id, requesterName: staff.name, type: "deletion" });
    const r1 = res();
    await require("../controllers/admin/privacyController").fulfillDataRequest({ params: { id: String(request._id) }, admin: x.admin }, r1);
    assert.equal(r1.code, 200, JSON.stringify(r1.body));
    assert.equal((await h.M.Membership.findById(staff.membership._id).lean()).status, "revoked");
    assert.equal(await h.M.Application.countDocuments({ _id: draft.id }), 0);
    assert.equal(await h.M.User.countDocuments({ _id: staff._id }), 0);

    // An owner: the bank is suspended until a new owner is confirmed, and held blood stays.
    const kept = await x.held(x.A);
    await h.M.User.updateOne({ _id: x.owner._id }, { $set: { password: await require("bcryptjs").hash("Secret#123", 4) } });
    const r2 = res();
    await require("../controllers/accountController/userController").deleteAccount({ user: x.owner, body: { password: "Secret#123" }, headers: {} }, r2);
    assert.equal(r2.code, 200, JSON.stringify(r2.body));
    const org = await h.M.Organization.findById(x.orgId).lean();
    assert.deepEqual([org.status, org.suspension.code, await x.status(kept)], ["suspended", "owner_left", "held"]);
  } finally {
    lifecycle.closeAccountForUser = real;
  }
});
