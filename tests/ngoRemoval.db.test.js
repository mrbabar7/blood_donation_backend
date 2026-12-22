// NGO removal (feature F0): the read-only NGO report on a real MongoDB, and the
// guarantee that no NGO route, model or directory type is left in the server.
//
// The database tests need the MongoDB binary (mongodb-memory-server). When it
// can't be downloaded they are skipped with the reason, never reported as passed.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

let mongod = null;
let mongoose = null;
let skipReason = null;

test.before(async () => {
  try {
    const { MongoMemoryServer } = require("mongodb-memory-server-core");
    mongod = await MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${(err && err.message) || err}`.slice(0, 200);
    return;
  }
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "ngoreport" });
});

test.after(async () => {
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const { buildReport } = require("../scripts/countNgoRecords");

test("report on a database with no NGO collection says so and changes nothing", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const db = mongoose.connection.db;
  await db.dropDatabase();
  const r = await buildReport(db);
  assert.equal(r.ngoCollectionExists, false);
  assert.equal(r.ngos, null);
  assert.deepEqual(r.labels, { hospitalsWithOldLabel: 0, bloodBanksWithOldLabel: 0 });
  const names = (await db.listCollections().toArray()).map((c) => c.name);
  assert.ok(!names.includes("ngos"), "the report must not create the collection");
});

test("report counts and lists leftover NGO records and old labels, and deletes nothing", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const db = mongoose.connection.db;
  await db.dropDatabase();
  const owner = new mongoose.Types.ObjectId();
  await db.collection("ngos").insertMany([
    { name: "Helping Hands", formType: "ngo", orgType: "Trust", isVerified: true, user: owner, image: "x.jpg", createdAt: new Date("2026-01-01") },
    { name: "Old Partner", formType: "partner", isVerified: false, archived: true, createdAt: new Date("2026-02-01") },
  ]);
  await db.collection("hospitals").insertMany([{ name: "H1", orgType: "Trust / NGO" }, { name: "H2", orgType: "Private" }]);
  await db.collection("bloodbanks").insertOne({ name: "B1", orgType: "NGO-run" });

  const r = await buildReport(db);
  assert.equal(r.ngoCollectionExists, true);
  assert.equal(r.ngos.total, 2);
  assert.equal(r.ngos.verified, 1);
  assert.equal(r.ngos.archived, 1);
  assert.equal(r.ngos.withImage, 1);
  assert.deepEqual(r.ngos.listed.map((x) => x.name), ["Helping Hands", "Old Partner"]);
  assert.equal(r.ngos.listed[0].ownerId, String(owner));
  assert.deepEqual(r.labels, { hospitalsWithOldLabel: 1, bloodBanksWithOldLabel: 1 });
  // Nothing was removed or changed.
  assert.equal(await db.collection("ngos").countDocuments(), 2);
  assert.equal(await db.collection("hospitals").countDocuments({ orgType: "Trust / NGO" }), 1);
});

test("no NGO model, controller, route or directory type remains", () => {
  const root = path.join(__dirname, "..");
  for (const f of ["models/ngoModel.js", "controllers/emergency/ngo.js", "controllers/emergency/NgoDiscovery.js"]) {
    assert.equal(fs.existsSync(path.join(root, f)), false, `${f} should be deleted`);
  }
  const router = fs.readFileSync(path.join(root, "routes/formRouter.js"), "utf8");
  assert.doesNotMatch(router, /ngo/i);
  const { ORG_TYPES } = require("../utils/directoryValidation");
  assert.deepEqual(Object.keys(ORG_TYPES).sort(), ["ambulance", "bloodbank", "hospital"]);
  const hospital = fs.readFileSync(path.join(root, "models/hospitalModel.js"), "utf8");
  assert.doesNotMatch(hospital, /NGO/);
});
