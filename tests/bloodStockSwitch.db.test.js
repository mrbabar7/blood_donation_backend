// The switch of the new Blood Bank: off by default and leaving no trace in the database,
// and refusing to work on a database without transactions. Runs on a standalone MongoDB.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bloodswitch" });

const names = async () => (await require("mongoose").connection.db.listCollections().toArray()).map((c) => c.name).filter((n) => /^blood_/.test(n));

test("off by default: 404, no job, no collections", async (t) => {
  if (h.skip(t)) return;
  delete process.env.NEW_BLOOD_BANK;
  const admin = await h.makeAdmin();
  const { user, orgId } = await h.approvedOrg(admin);
  assert.equal((await h.call(admin, "GET", `/admin/organization-oversight/${orgId}`)).body.newBloodBank, false);
  const url = `/organizations/workspace/${orgId}/blood-stock`;
  assert.equal((await h.call(user, "GET", url)).status, 404);
  assert.equal((await h.call(user, "POST", `${url}/batches`, {}, { "idempotency-key": "some-key-1" })).status, 404);
  assert.equal((await h.call(user, "GET", "/blood-requests")).status, 404);
  assert.equal((await h.call(user, "GET", `/organizations/workspace/${orgId}/blood-requests`)).status, 404);
  assert.equal((await h.call(await h.makeAdmin("platform_admin"), "GET", "/admin/blood-bank/settings")).status, 404);
  assert.equal(await require("../services/bloodBank/jobs").runDaily(), null);
  assert.equal(await require("../services/bloodBank/jobs").runMinute(), null);
  await assert.rejects(require("../services/bloodBank/transaction").run(async () => 1), { status: 404 });
  assert.deepEqual(await names(), []);
  assert.equal((await h.call(user, "GET", `/organizations/workspace/${orgId}/inventory`)).status, 200, "the current stock works");
});

test("on, but the database has no transactions: refuses with 503 and creates nothing", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId } = await h.approvedOrg(await h.makeAdmin());
  process.env.NEW_BLOOD_BANK = "on";
  t.after(() => delete process.env.NEW_BLOOD_BANK);
  const r = await h.call(user, "GET", `/organizations/workspace/${orgId}/blood-stock`);
  assert.deepEqual([r.status, r.body.code], [503, "BLOOD_BANK_UNAVAILABLE"]);
  assert.deepEqual(await names(), []);
});
