// What the public sees of a branch's stock: levels that follow the free bags through every
// change, never a number, on a real MongoDB replica set.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bloodlevels" });
const b = require("./helpers/bloodBank")(h);
const levels = require("../services/bloodBank/levels");

const bank = async () => {
  const x = await h.approvedOrg(await h.makeAdmin());
  return { ...x, bid: String(x.branch._id) };
};
const listing = (bid) => h.M.BloodBank.findOne({ branchId: bid }).lean();
const level = async (bid, g = "O+") => ((await listing(bid)).stock.find((s) => s.bloodGroup === g) || {}).level;

test("the level counts only free whole blood and red cells", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, bid } = await bank();
  assert.equal((await listing(bid)).stockUpdatedAt, null);
  const id = await b.stock(user, orgId, bid, { units: 6 }, { cleared: false });
  assert.equal(await level(bid), "none", "bags in testing can't be given");
  const ok = async (rest, body) => assert.equal((await b.post(user, orgId, `/batches/${id}/${rest}`, body)).status, 200);
  await ok("clear", { units: 6 });
  assert.equal(await level(bid), "medium");
  await b.stock(user, orgId, bid, { units: 9, component: "whole_blood" });
  assert.equal(await level(bid), "high", "both count together");
  await b.stock(user, orgId, bid, { bloodGroup: "A+", component: "plasma", units: 20, expiresOn: h.day(200) });
  assert.equal(await level(bid, "A+"), "none", "plasma doesn't count");
  await ok("discard", { units: 5, reason: "damaged" });
  assert.equal(await level(bid), "medium");
  await ok("back-to-testing", { units: 1 });
  const l = await listing(bid);
  const { Operation } = b.models();
  assert.equal(+l.stockUpdatedAt, +(await Operation.findOne({ branchId: bid }).sort({ at: -1 }).lean()).at);

  const r = await h.call(null, "GET", "/forms/bloodbanks?limit=30&bloodGroup=O%2B");
  const seen = r.body.data.find((x) => String(x._id) === String(l._id));
  assert.deepEqual(Object.keys(seen.stock[0]).sort(), ["_id", "bloodGroup", "level"], "no numbers");
  assert.deepEqual(seen.levels, [{ component: "plasma", bloodGroup: "A+", level: "high" }, { component: "whole_blood", bloodGroup: "O+", level: "medium" }], "every component on its own, only what is free");
  assert.equal(seen.stockRevision, undefined);
});

test("holding, releasing, moving and expiry change the level too", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, org, branch, bid } = await bank();
  const { run } = require("../services/bloodBank/transaction");
  const holds = require("../services/bloodBank/holds");
  const stock = require("../services/bloodBank/stock");
  const id = await b.stock(user, orgId, bid, { units: 5, expiresOn: h.day(3) });
  assert.equal(await level(bid), "medium");
  const requestId = new (require("mongoose").Types.ObjectId)();
  await run((s) => holds.hold(s, { requestId, organizationId: org._id, branchId: branch._id, bloodGroup: "O+", component: "red_cells", units: 1, until: Date.now() + 3600e3, actor: user }));
  assert.equal(await level(bid), "low", "a held bag isn't free");
  await run((s) => holds.release(s, { requestId, organizationId: org._id, reason: "test", actor: user }));
  assert.equal(await level(bid), "medium");

  // An action that fails changes nothing.
  await assert.rejects(run(async (s) => {
    await holds.hold(s, { requestId, organizationId: org._id, branchId: branch._id, bloodGroup: "O+", component: "red_cells", units: 5, until: Date.now() + 3600e3, actor: user });
    throw new Error("stop");
  }), /stop/);
  assert.equal(await level(bid), "medium");

  const second = await b.secondBranch(org, branch);
  await require("../services/organizations/listing").syncOrganization(org._id);
  assert.equal((await b.post(user, orgId, `/batches/${id}/transfer`, { toBranchId: String(second._id), units: 2 })).status, 200);
  assert.deepEqual([await level(bid), await level(second._id)], ["low", "low"], "both branches");

  const later = Date.now() + 5 * 86400e3;
  await levels.publish(bid, { now: later });
  assert.equal(await level(bid), "none", "expired bags don't count, even before the job closes them");
  const touched = +(await listing(bid)).stockUpdatedAt;
  assert.equal(await stock.expireDue({ now: later }), 5);
  await levels.publish(bid, { now: later });
  assert.equal(+(await listing(bid)).stockUpdatedAt, touched, "bags that expire by themselves aren't an update by the staff");
  assert.deepEqual([await level(bid), await level(second._id)], ["none", "none"]);
});

test("many changes at once end with the right level, and a missed update is repaired", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, bid } = await bank();
  const id = await b.stock(user, orgId, bid, { units: 20 }, { cleared: false });
  const done = await Promise.all(Array.from({ length: 15 }, () => b.post(user, orgId, `/batches/${id}/clear`, { units: 1 })));
  assert.deepEqual([...new Set(done.map((r) => r.status))], [200]);
  assert.equal(await level(bid), "high");

  // Whatever the listing said before, such as a level set by hand, gives way to the bags.
  await h.M.BloodBank.updateOne({ branchId: bid }, { $set: { stock: [{ bloodGroup: "B+", level: "high" }] } });
  assert.ok(await levels.refresh() >= 1);
  assert.deepEqual([await level(bid), await level(bid, "B+")], ["high", "none"]);
  const before = await listing(bid);
  await levels.refresh();
  assert.deepEqual(await listing(bid), before, "nothing is written when nothing changed");
});
