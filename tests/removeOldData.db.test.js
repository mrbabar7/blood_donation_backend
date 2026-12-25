// The testing database cleanup: old rows go, everything current stays, and nothing is
// deleted without the exact server and database names.
const test = require("node:test");
const assert = require("node:assert/strict");
const { cleanup, confirmTarget } = require("../scripts/removeOldData");

let mongod = null;
let client = null;
let skipReason = null;
test.before(async () => {
  try {
    mongod = await require("mongodb-memory-server-core").MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${(err && err.message) || err}`.slice(0, 200);
    return;
  }
  client = await new (require("mongoose").mongo.MongoClient)(mongod.getUri()).connect();
});
test.after(async () => {
  if (client) await client.close();
  if (mongod) await mongod.stop();
});

test("names must match exactly before anything is deleted", () => {
  const target = { host: "db.testing", db: "blood_testing" };
  assert.deepEqual(confirmTarget([], target), { apply: false });
  assert.deepEqual(confirmTarget(["--apply", "--host=db.testing", "--db=blood_testing"], target), { apply: true });
  for (const argv of [["--apply"], ["--apply", "--db=blood_testing"], ["--apply", "--host=db.testing", "--db=blood"], ["--apply", "--host=other", "--db=blood_testing"]])
    assert.throws(() => confirmTarget(argv, target), /Nothing was deleted/);
});

test("removes only old rows; a look first changes nothing; a second run finds nothing", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const db = client.db("cleanup");
  const oid = () => new (require("mongoose").Types.ObjectId)();
  const [oldId, cardId, oldBank, bank, org] = [oid(), oid(), oid(), oid(), oid()];
  const both = (name, make) => db.collection(name).insertMany([make(oldId, "old"), make(cardId, "new")]);
  await db.collection("donationrequests").insertMany([{ _id: oldId, status: "completed" }, { _id: cardId, engine: "v2", status: "lifecycle_v2", lc: { stage: "pending" } }]);
  await db.collection("donationrequests").createIndexes([{ key: { status: 1, createdAt: -1 } }, { key: { expireAt: 1 }, expireAfterSeconds: 0 }, { key: { seekerId: 1, donorId: 1 } }]);
  for (const c of ["messages", "calls", "chatflags", "donationlogs", "requestevents"]) await both(c, (requestId, tag) => ({ requestId, tag }));
  await db.collection("notifications").insertMany([{ data: { requestId: String(oldId) } }, { params: { requestId: oldId } }, { link: "/my-directories" }, { tag: "new", data: { cardId: String(cardId), requestId: String(cardId) } }, { tag: "new", link: "/chats" }]);
  await db.collection("bloodbanks").insertMany([{ _id: oldBank, name: "Old" }, { _id: bank, name: "City", organizationId: org }]);
  await db.collection("hospitals").insertMany([{ name: "Old", organizationId: null }, { name: "City", organizationId: org }]);
  await db.collection("bankreservations").insertMany([{ bankId: oldBank }, { bankId: bank }]);
  await db.collection("users").insertMany([{ name: "A", quietHours: { enabled: true } }, { name: "B" }]);
  await db.collection("nominations").insertOne({ a: 1 });

  const count = async () => Object.fromEntries(await Promise.all((await db.listCollections().toArray()).map(async (c) => [c.name, await db.collection(c.name).countDocuments()])));
  const before = await count();
  const seen = await cleanup(db);
  assert.deepEqual(await count(), before, "looking changes nothing");
  assert.deepEqual(await cleanup(db, { apply: true }), seen, "it deletes exactly what it showed");
  assert.deepEqual(Object.fromEntries(Object.entries(await count()).sort()), {
    bankreservations: 1, bloodbanks: 1, calls: 1, chatflags: 1, donationlogs: 1, donationrequests: 1, hospitals: 1, messages: 1, notifications: 2, requestevents: 1, users: 2,
  });
  assert.equal(await db.collection("messages").countDocuments({ tag: "new" }), 1);
  assert.equal(await db.collection("notifications").countDocuments({ tag: "new" }), 2);
  const card = await db.collection("donationrequests").findOne({ _id: cardId });
  assert.deepEqual([card.engine, card.status, card.lc.stage], ["v2", undefined, "pending"]);
  assert.equal((await db.collection("users").findOne({ name: "A" })).quietHours, undefined);
  assert.deepEqual((await db.collection("donationrequests").indexes()).map((i) => i.name).sort(), ["_id_", "seekerId_1_donorId_1"]);
  assert.ok((await cleanup(db, { apply: true })).every(([, n]) => n === 0));
});
