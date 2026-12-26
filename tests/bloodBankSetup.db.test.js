// The Blood Bank refuses to work on a database without transactions. Runs on a standalone
// MongoDB; every other test uses a replica set.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bloodsetup", replicaSet: false });

const names = async () => (await require("mongoose").connection.db.listCollections().toArray()).map((c) => c.name).filter((n) => /^blood_/.test(n));

test("without transactions: 503, nothing is created, no approval is half saved, and other services work", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const person = await h.makeUser();
  const r = await h.call(person, "GET", "/blood-requests");
  assert.deepEqual([r.status, r.body.code], [503, "BLOOD_BANK_UNAVAILABLE"]);
  await assert.rejects(require("../services/bloodBank/transaction").run(async () => 1), { status: 503 });
  assert.equal(await require("../services/bloodBank/jobs").runDaily(), null);
  assert.equal(await require("../services/bloodBank/jobs").runMinute(), null);

  const { app } = await h.claimed(admin);
  await h.passAllChecks(admin, app.id);
  await h.passVideo(admin, app.id);
  assert.equal((await h.call(admin, "POST", h.A(app.id, "/approve"), {})).status, 200);
  const confirmed = await h.call(await h.makeAdmin(), "POST", h.A(app.id, "/approve/confirm"), h.CONFIRMED);
  assert.deepEqual([confirmed.status, confirmed.body.code], [503, "BLOOD_BANK_UNAVAILABLE"]);
  assert.equal((await h.M.Application.findById(app.id).lean()).status, "in_review");

  assert.ok((await h.approvedOrg(admin, { type: "ambulance" })).orgId);
  assert.deepEqual(await names(), []);
});
