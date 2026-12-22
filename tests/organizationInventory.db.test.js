// F6 blood inventory on a real MongoDB: batches with dates, issuing, discarding, counts,
// transfers between branches, expiry, public levels that follow usable units, and who may
// do what.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "orginventory" });

const W = (orgId, rest = "") => `/organizations/workspace/${orgId}${rest}`;
const lot = (branchId, over = {}) => ({
  branchId: String(branchId), bloodGroup: "O+", component: "red_cells", units: 6,
  collectedOn: h.day(-2), expiresOn: h.day(30), reference: "", ...over,
});
const levelOf = async (branchId, g) => {
  const l = await h.M.BloodBank.findOne({ branchId }).lean();
  return (l.stock.find((x) => x.bloodGroup === g) || {}).level;
};

test("receiving, issuing, discarding and counting keep stock, history and public levels in step", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, branch } = await h.approvedOrg(admin);

  // Validation: dates, shelf life, units.
  let r = await h.call(user, "POST", W(orgId, "/inventory/lots"), lot(branch._id, { units: 0, expiresOn: h.day(-1), bloodGroup: "Z" }));
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.units && r.body.errors.expiresOn && r.body.errors.bloodGroup);
  r = await h.call(user, "POST", W(orgId, "/inventory/lots"), lot(branch._id, { component: "platelets", expiresOn: h.day(30) }));
  assert.equal(r.status, 400, "platelets don't keep for a month");
  assert.match(r.body.errors.expiresOn, /7 days/);
  r = await h.call(user, "POST", W(orgId, "/inventory/lots"), lot(branch._id, { collectedOn: h.day(1) }));
  assert.ok(r.body.errors.collectedOn);

  r = await h.call(user, "POST", W(orgId, "/inventory/lots"), lot(branch._id, { reference: "BAG-1" }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const a = r.body.lot;
  assert.equal(a.units, 6);
  assert.equal(await levelOf(branch._id, "O+"), "medium", "6 units is a medium level");
  r = await h.call(user, "POST", W(orgId, "/inventory/lots"), lot(branch._id, { reference: "BAG-1" }));
  assert.equal(r.body.code, "DUPLICATE_REFERENCE");
  // Plasma doesn't count towards what seekers see.
  r = await h.call(user, "POST", W(orgId, "/inventory/lots"), lot(branch._id, { bloodGroup: "A+", component: "plasma", units: 20, expiresOn: h.day(200) }));
  assert.equal(r.status, 201);
  assert.equal(await levelOf(branch._id, "A+"), "none");

  // Issue more than is left: refused. Issue the rest: depleted, level falls.
  r = await h.call(user, "POST", W(orgId, `/inventory/lots/${a.id}/issue`), { units: 7 });
  assert.equal(r.body.code, "NOT_ENOUGH_UNITS");
  r = await h.call(user, "POST", W(orgId, `/inventory/lots/${a.id}/issue`), { units: 2, note: "Patient at ward 3" });
  assert.equal(r.status, 200);
  assert.equal(r.body.lot.units, 4);
  assert.equal(await levelOf(branch._id, "O+"), "low");

  // Discard needs a reason; "other" needs words.
  r = await h.call(user, "POST", W(orgId, `/inventory/lots/${a.id}/discard`), { units: 1 });
  assert.ok(r.body.errors.reason);
  r = await h.call(user, "POST", W(orgId, `/inventory/lots/${a.id}/discard`), { units: 1, reason: "other" });
  assert.ok(r.body.errors.note);
  r = await h.call(user, "POST", W(orgId, `/inventory/lots/${a.id}/discard`), { units: 1, reason: "damaged" });
  assert.equal(r.body.lot.units, 3);

  // A count needs the revision the counter saw and a reason.
  const seen = r.body.lot.revision;
  r = await h.call(user, "POST", W(orgId, `/inventory/lots/${a.id}/count`), { units: 2, revision: seen, note: "x" });
  assert.ok(r.body.errors.note);
  r = await h.call(user, "POST", W(orgId, `/inventory/lots/${a.id}/count`), { units: 2, revision: seen - 1, note: "Fridge count" });
  assert.equal(r.body.code, "STALE");
  r = await h.call(user, "POST", W(orgId, `/inventory/lots/${a.id}/count`), { units: 2, revision: seen, note: "Fridge count" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(user, "POST", W(orgId, `/inventory/lots/${a.id}/issue`), { units: 2 });
  assert.equal(r.body.lot.units, 0);
  assert.equal(r.body.lot.status, "depleted");
  assert.equal(await levelOf(branch._id, "O+"), "none");

  // History, newest first, with who did it.
  r = await h.call(user, "GET", W(orgId, "/inventory/movements"));
  const types = r.body.items.map((m) => m.type);
  assert.deepEqual(types.slice(0, 5), ["issued", "counted", "discarded", "issued", "received"]);
  assert.equal(r.body.items[1].units, -1);
  assert.ok(r.body.items.every((m) => m.actorName));

  // Summary and lot lists.
  r = await h.call(user, "GET", W(orgId, "/inventory"));
  assert.equal(r.status, 200);
  const b = r.body.branches[0];
  assert.equal(b.mode, "units");
  assert.equal(b.counts.find((c) => c.bloodGroup === "A+").byComponent.plasma, 20);
  assert.equal(r.body.canUpdate, true);
  r = await h.call(user, "GET", W(orgId, "/inventory/lots?status=depleted"));
  assert.equal(r.body.total, 1);

  // Activity feed has the changes; the old stock screen can't overwrite counted levels.
  const feed = (await h.call(user, "GET", W(orgId, "/activity"))).body.items.map((x) => x.type);
  assert.ok(feed.includes("inventory_received") && feed.includes("inventory_issued"));
  const listing = await h.M.BloodBank.findOne({ branchId: branch._id }).lean();
  r = await h.call(user, "PUT", `/forms/update-bloodbank/${listing._id}`, { stock: [{ bloodGroup: "O+", level: "high" }] });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "USES_INVENTORY");
  r = await h.call(user, "PUT", W(orgId, "/inventory/levels"), { branchId: String(branch._id), stock: [] });
  assert.equal(r.body.code, "USES_INVENTORY");
});

test("two people taking the last units: one succeeds, the other is told", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, org, branch } = await h.approvedOrg(admin);
  const other = await h.makeUser();
  await h.M.Membership.create({ organizationId: org._id, userId: other._id, role: "inventory_officer", status: "active", branchIds: [] });
  let r = await h.call(user, "POST", W(orgId, "/inventory/lots"), lot(branch._id, { units: 1 }));
  const id = r.body.lot.id;
  const both = await Promise.all([
    h.call(user, "POST", W(orgId, `/inventory/lots/${id}/issue`), { units: 1 }),
    h.call(other, "POST", W(orgId, `/inventory/lots/${id}/issue`), { units: 1 }),
  ]);
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
  const moves = await h.M.Movement.countDocuments({ lotId: id, type: "issued" });
  assert.equal(moves, 1);
});

test("manual levels for branches that don't count units, and who may change stock", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, org, branch } = await h.approvedOrg(admin);
  const desk = await h.makeUser();
  const officer = await h.makeUser();
  const outsider = await h.makeUser();
  await h.M.Membership.create({ organizationId: org._id, userId: desk._id, role: "front_desk", status: "active", branchIds: [] });
  await h.M.Membership.create({ organizationId: org._id, userId: officer._id, role: "inventory_officer", status: "active", branchIds: [branch._id] });

  let r = await h.call(officer, "PUT", W(orgId, "/inventory/levels"), { branchId: String(branch._id), stock: [{ bloodGroup: "B-", level: "high" }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await levelOf(branch._id, "B-"), "high");
  assert.equal(await levelOf(branch._id, "O+"), "none", "groups not sent are out");
  r = await h.call(officer, "PUT", W(orgId, "/inventory/levels"), { branchId: String(branch._id), stock: [{ bloodGroup: "B-", level: "lots" }] });
  assert.equal(r.status, 400);
  // The retired owner stock screen's PUT follows the same rules (older app versions).
  const listing = await h.M.BloodBank.findOne({ branchId: branch._id }).lean();
  r = await h.call(user, "PUT", `/forms/update-bloodbank/${listing._id}`, {});
  assert.equal(r.status, 400, "no stock sent, nothing changes");
  assert.equal(await levelOf(branch._id, "B-"), "high");
  r = await h.call(user, "PUT", `/forms/update-bloodbank/${listing._id}`, { stock: [{ bloodGroup: "B-", level: "low" }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await levelOf(branch._id, "B-"), "low");

  // Front desk can look but not change; outsiders can't look.
  r = await h.call(desk, "GET", W(orgId, "/inventory"));
  assert.equal(r.status, 200);
  assert.equal(r.body.canUpdate, false);
  assert.equal(r.body.branches[0].mode, "levels");
  r = await h.call(desk, "POST", W(orgId, "/inventory/lots"), lot(branch._id));
  assert.equal(r.status, 403);
  r = await h.call(outsider, "GET", W(orgId, "/inventory"));
  assert.equal(r.status, 404);

  // Suspended: reading still works, changes don't.
  await h.M.Organization.updateOne({ _id: org._id }, { $set: { status: "suspended", suspension: { reason: "x", code: "admin", at: new Date() } } });
  r = await h.call(officer, "GET", W(orgId, "/inventory"));
  assert.equal(r.status, 200);
  r = await h.call(officer, "POST", W(orgId, "/inventory/lots"), lot(branch._id));
  assert.equal(r.status, 423);
});

test("transfers stay within the organization and the branches a member works at; expired batches leave stock", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, org, branch } = await h.approvedOrg(admin);
  const { _id, createdAt, updatedAt, ...copy } = branch;
  const second = await h.M.Branch.create({
    ...copy, name: "Johar", isMain: false, dedupeActive: false,
    licence: { ...branch.licence, number: "PBTA/LHR/X1", key: "pbtalhrx1" },
  });
  const otherOrg = await h.approvedOrg(admin);
  const officer = await h.makeUser();
  await h.M.Membership.create({ organizationId: org._id, userId: officer._id, role: "inventory_officer", status: "active", branchIds: [branch._id] });

  let r = await h.call(user, "POST", W(orgId, "/inventory/lots"), lot(branch._id, { units: 10, bloodGroup: "AB-" }));
  const id = r.body.lot.id;
  r = await h.call(user, "POST", W(orgId, `/inventory/lots/${id}/transfer`), { units: 3, toBranchId: String(otherOrg.branch._id) });
  assert.equal(r.status, 404, "not another organization's branch");
  r = await h.call(officer, "POST", W(orgId, `/inventory/lots/${id}/transfer`), { units: 3, toBranchId: String(second._id) });
  assert.equal(r.status, 403, "not a branch the officer doesn't work at");
  r = await h.call(user, "POST", W(orgId, `/inventory/lots/${id}/transfer`), { units: 3, toBranchId: String(second._id) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.from.units, 7);
  assert.equal(r.body.to.units, 3);
  assert.equal(r.body.to.expiresOn, r.body.from.expiresOn, "dates travel with the units");

  // The officer only sees their branch.
  r = await h.call(officer, "GET", W(orgId, "/inventory/lots"));
  assert.equal(r.body.total, 1);
  r = await h.call(officer, "GET", W(orgId, `/inventory/lots?branchId=${second._id}`));
  assert.equal(r.status, 403);
  r = await h.call(officer, "GET", W(orgId, "/inventory"));
  assert.equal(r.body.branches.length, 1);

  // A batch past its date can't be issued, only discarded; the daily job moves it out.
  await h.M.Lot.collection.updateOne({ _id: new (require("mongoose").Types.ObjectId)(id) }, { $set: { expiresOn: h.day(0) } });
  r = await h.call(user, "POST", W(orgId, `/inventory/lots/${id}/issue`), { units: 1 });
  assert.equal(r.body.code, "LOT_EXPIRED");
  const inventory = require("../services/organizations/inventory");
  const done = await inventory.expireLots();
  assert.ok(done.expired >= 1);
  assert.equal(await levelOf(branch._id, "AB-"), "none");
  assert.equal(await h.M.Movement.countDocuments({ lotId: id, type: "expired" }), 1);
  assert.equal((await inventory.expireLots()).expired, 0, "safe to run twice");

  // Dashboard warns about units close to expiry.
  await h.call(user, "POST", W(orgId, "/inventory/lots"), lot(second._id, { units: 2, expiresOn: h.day(2) }));
  r = await h.call(user, "GET", W(orgId, "/dashboard"));
  assert.ok(r.body.dashboard.alerts.some((a) => a.code === "STOCK_EXPIRING"));
  assert.equal(r.body.dashboard.branches.find((b) => b.id === String(second._id)).expiringUnits, 2);
});
