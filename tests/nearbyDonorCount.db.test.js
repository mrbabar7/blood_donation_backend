// The total shown on Seeker Home equals the donors the paged list really returns.
// Real MongoDB; skipped with the reason when the binary is not there.
const test = require("node:test");
const assert = require("node:assert/strict");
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
  await mongoose.connect(mongod.getUri(), { dbName: "count" });
});
test.after(async () => {
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test("the count matches the list over all pages, by position and by area", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { Donor } = require("../models/formModel");
  await Donor.init();
  const { getNearbyDonors, countNearbyDonors } = require("../controllers/seekerController/nearbyDonors");
  const oid = () => new mongoose.Types.ObjectId();
  const donor = (over) => Donor.create({ userId: oid(), fullName: "D", age: 30, gender: "Male", bloodType: "O+", mobileNumber: "x", province: "Punjab", district: "Lahore", ...over });
  const at = (km) => ({ latitude: 31.5 + km / 111, longitude: 74.3 });
  await Promise.all([1, 2, 5, 9].map((km) => donor({ location: at(km) })));
  await donor({ location: at(40) }); // out of range
  await donor({ location: at(3), bloodType: "B+" });
  await donor({}); // no position: found by area
  const call = async (fn, query) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, set() { return this; } };
    await fn({ user: { id: String(oid()) }, query }, res);
    return res;
  };
  const listed = async (query) => {
    let n = 0;
    let cursor;
    do {
      const { body } = await call(getNearbyDonors, { ...query, limit: "2", ...(cursor ? { cursor } : {}) });
      n += body.donors.length;
      cursor = body.pagination.nextCursor;
    } while (cursor);
    return n;
  };
  const near = { bloodType: "O+", userLat: "31.5", userLng: "74.3", maxDistanceKm: "12" };
  for (const [query, expected] of [[near, 4], [{ ...near, geoProvince: "Punjab", geoDistrict: "Lahore" }, 5], [{ bloodType: "O+", province: "Punjab" }, 6], [{ bloodType: "AB-", province: "Punjab" }, 0], [{}, 0]]) {
    const { body } = await call(countNearbyDonors, query);
    assert.equal(body.count, expected, JSON.stringify(query));
    assert.equal(await listed(query), expected, JSON.stringify(query));
  }
  assert.equal((await call(countNearbyDonors, { userLat: "95", userLng: "1" })).code, 400);
});
