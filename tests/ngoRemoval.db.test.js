// NGO removal (feature F0): the development-data cleanup on a real MongoDB, and the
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
  await mongoose.connect(mongod.getUri(), { dbName: "ngocleanup_dev" });
});

test.after(async () => {
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const { removeNgoData, checkTarget } = require("../scripts/removeNgoData");

// Storage double: records what was deleted instead of calling Cloudinary.
function fakeStorage() {
  const deleted = [];
  return {
    deleted,
    async deleteByUrl(url) {
      deleted.push(url);
      return url.includes("images/ngo/");
    },
    async deleteFolder() {
      return { cloudinaryObjects: 2, localFolderRemoved: false };
    },
    async remaining() {
      return { cloudinaryObjects: 0, localFolder: false };
    },
  };
}

test("only a confirmed, non-production database is accepted", () => {
  assert.throws(() => checkTarget({ nodeEnv: "production", connectedDb: "dev", confirmedDb: "dev" }), /production/);
  assert.throws(() => checkTarget({ nodeEnv: "development", connectedDb: "blood_prod", confirmedDb: "blood_prod" }), /production/);
  assert.throws(() => checkTarget({ nodeEnv: "development", connectedDb: "blood_dev", confirmedDb: null }), /--database=blood_dev/);
  assert.throws(() => checkTarget({ nodeEnv: "development", connectedDb: "blood_dev", confirmedDb: "other" }), /--database/);
  assert.doesNotThrow(() => checkTarget({ nodeEnv: "development", connectedDb: "blood_dev", confirmedDb: "blood_dev" }));
});

test("removes NGO records, photos, notifications and audit entries, and keeps generic data", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const db = mongoose.connection.db;
  await db.dropDatabase();
  await db.collection("ngos").insertMany([
    { name: "Helping Hands", image: "https://res.cloudinary.com/x/image/upload/v1/images/ngo/a.jpg" },
    { name: "City Care", image: "" },
    { name: "Shared Name" },
  ]);
  await db.collection("hospitals").insertMany([
    { name: "H1", orgType: "Trust / NGO" },
    { name: "H2", orgType: "Private" },
    { name: "Shared Name", orgType: "Private" },
  ]);
  await db.collection("bloodbanks").insertOne({ name: "B1", orgType: "NGO-run" });
  await db.collection("adminnotifications").insertMany([
    { type: "org_submitted", meta: { model: "NGO", id: "1" } },
    { type: "org_submitted", meta: { model: "Hospital", id: "2" } },
  ]);
  await db.collection("auditlogs").insertMany([
    { category: "directories", action: "Suspended NGO “Helping Hands”: spam" },
    { category: "directories", action: "Suspended hospital “H2”: spam" },
    { category: "verification", action: "Approved verification for Helping Hands" },
    { category: "verification", action: "Rejected verification for City Care: blurry" },
    { category: "verification", action: "Approved verification for Shared Name" },
    { category: "verification", action: "Approved verification for H2" },
  ]);
  await db.collection("notifications").insertMany([
    { message: "x", link: "/directory/ngos" },
    { message: "y", link: "/requests/1", data: { screen: "RequestDetails" } },
    { message: "z", link: "/mongo-help" },
  ]);

  const storage = fakeStorage();
  const r = await removeNgoData(db, { storage });

  assert.equal(r.ngoRecords, 3);
  assert.deepEqual(r.photos, { deleted: 1, notFound: 0, skipped: 0 });
  assert.equal(r.adminNotifications, 1);
  assert.equal(r.auditLogs, 3);
  assert.equal(r.userNotifications, 1);
  assert.deepEqual(r.relabelled, { hospitals: 1, bloodbanks: 1 });
  assert.equal(r.remaining.ngosCollection, false);
  assert.equal(r.remaining.adminNotifications, 0);
  assert.equal(r.remaining.directoryAuditLogs, 0);
  assert.equal(r.remaining.userNotifications, 0);
  assert.deepEqual(r.remaining.oldLabels, { hospitals: 0, bloodbanks: 0 });

  // Generic data is kept.
  assert.equal(await db.collection("hospitals").countDocuments(), 3);
  assert.equal(await db.collection("hospitals").countDocuments({ orgType: "Trust / Charitable" }), 1);
  assert.equal(await db.collection("bloodbanks").countDocuments({ orgType: "Charitable / Non-profit" }), 1);
  assert.equal(await db.collection("adminnotifications").countDocuments({ "meta.model": "Hospital" }), 1);
  const actions = (await db.collection("auditlogs").find().toArray()).map((a) => a.action).sort();
  assert.deepEqual(actions, [
    "Approved verification for H2",
    "Approved verification for Shared Name",
    "Suspended hospital “H2”: spam",
  ]);
  assert.equal(await db.collection("notifications").countDocuments(), 2);

  // Running it again finds nothing more and changes nothing.
  const again = await removeNgoData(db, { storage });
  assert.equal(again.ngoRecords, 0);
  assert.equal(again.auditLogs, 0);
  assert.equal(await db.collection("hospitals").countDocuments(), 3);
});

test("without confirmed storage, files are left alone and reported as skipped", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const db = mongoose.connection.db;
  await db.dropDatabase();
  await db.collection("ngos").insertOne({ name: "Helping Hands", image: "https://res.cloudinary.com/x/image/upload/v1/images/ngo/a.jpg" });
  const r = await removeNgoData(db, { storage: null });
  assert.deepEqual(r.photos, { deleted: 0, notFound: 0, skipped: 1 });
  assert.equal(r.storageFolder, null);
  assert.equal(r.remaining.ngosCollection, false);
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
