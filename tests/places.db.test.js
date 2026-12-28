// Provinces, cities and their map positions (services/places.js), and the rule that every saved
// address, donor profile and branch has a city of its own province. On a real MongoDB.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const h = require("./helpers/orgHarness")({ dbName: "places" });
const places = require("../services/places");
const standard = require("../config/cityCoordinates.json");
const { haversineKm } = require("../utils/geo");

const Region = require("../models/regionModel");
const Address = require("../models/addressModel");
const { Donor } = require("../models/formModel");
const address = require("../controllers/authController/addressController");
const regions = require("../controllers/admin/regionsController");
const { registerAsDonor } = require("../controllers/donorController/registerAsDonor");
const { updateDonorProfile } = require("../controllers/donorController/updateDonorProfile");

const skip = (t) => (h.skipReason ? (t.skip(h.skipReason), true) : false);
const oid = () => new (require("mongoose").Types.ObjectId)();
const run = async (ctl, req) => {
  const out = { status: 200, body: null };
  const res = { status: (s) => ((out.status = s), res), json: (b) => ((out.body = JSON.parse(JSON.stringify(b))), res) };
  await ctl({ headers: {}, query: {}, params: {}, body: {}, ...req }, res);
  return out;
};
const admin = { _id: oid(), name: "Admin" };
const reset = async (rows = []) => {
  await Region.deleteMany({});
  if (rows.length) await Region.create(rows);
  places.forget();
};

test("the standard list has a valid position for every city", () => {
  for (const [province, cities] of Object.entries(standard)) {
    if (province.startsWith("_")) continue;
    for (const [city, [lat, lng]] of Object.entries(cities)) assert.ok(lat > 23.5 && lat < 37.2 && lng > 60.8 && lng < 77.9, `${city}, ${province}`);
  }
});

test("Village 7-1-AL near Akhtarabad is nearest to Renala Khurd, not Okara", () => {
  const near = Object.entries(standard.Punjab).map(([c, [lat, lng]]) => [c, haversineKm(30.9235937, 73.6819375, lat, lng)]).sort((a, b) => a[1] - b[1]);
  assert.equal(near[0][0], "Renala Khurd");
});

test("a Plus Code, coordinates or a bare number is not an address", () => {
  for (const bad of ["XW2+XM2", "8J3PXW2P+XM", "30.9235, 73.6819", "12", ""]) assert.equal(places.isUnreadableAddress(bad), true, bad);
  for (const ok of ["Village 7-1-AL, Akhtarabad", "House 5", "گاؤں 7-1", "XW2P+XM Akhtarabad"]) assert.equal(places.isUnreadableAddress(ok), false, ok);
});

test("a city is checked against the admin's list and the standard one", async (t) => {
  if (skip(t)) return;
  await reset([
    { province: "Punjab", cities: ["Lahore", "New Colony"] },
    { province: "Sindh", cities: ["Karachi"], status: "coming_soon" },
  ]);
  assert.deepEqual(await places.checkPlace(" punjab", "new  colony"), { ok: true, province: "Punjab", city: "New Colony" });
  assert.equal((await places.checkPlace("Punjab", "Renala Khurd")).ok, true, "offered by an app that is offline");
  assert.deepEqual(await places.checkPlace("Punjab", "Karachi"), { ok: false, field: "city" });
  assert.deepEqual(await places.checkPlace("Sindh", "Karachi"), { ok: false, field: "province" }, "not open yet");
  assert.deepEqual(await places.checkPlace("Punjabi", "Lahore"), { ok: false, field: "province" });
  assert.equal((await places.checkPlace("Balochistan", "Quetta")).ok, true, "not in the database: the standard list");
});

test("GET /regions gives each city its position, the admin's own first", async (t) => {
  if (skip(t)) return;
  await reset([{ province: "Punjab", cities: ["Okara", "New Colony", "Unplaced"], positions: [{ city: "New Colony", latitude: 31.1, longitude: 73.2 }] }]);
  const { body } = await run(regions.getPublicRegions, {});
  assert.deepEqual(body.regions[0].cities, ["Okara", "New Colony", "Unplaced"]);
  assert.deepEqual(body.regions[0].cityCoords, { Okara: standard.Punjab.Okara, "New Colony": [31.1, 73.2] });
  assert.equal(body.regions[0].positions, undefined);
});

test("an admin places a city; wrong positions are refused and other fields can't be written", async (t) => {
  if (skip(t)) return;
  await reset([{ province: "Punjab", cities: ["Okara", "New Colony"] }]);
  const id = String((await Region.findOne())._id);
  const put = (body) => run(regions.updateRegion, { params: { id }, body, admin });
  assert.equal((await put({ positions: [{ city: "New Colony", latitude: 31.1, longitude: 73.2 }], createdAt: 0 })).status, 200);
  assert.equal((await Region.findOne()).positions.length, 1);
  for (const bad of [
    [{ city: "Karachi", latitude: 24.8, longitude: 67 }],
    [{ city: "Okara", latitude: "31", longitude: 73 }],
    [{ city: "Okara", latitude: 0, longitude: 0 }],
    [{ city: "Okara", latitude: 73.2, longitude: 31.1 }],
    "x",
  ]) assert.equal((await put({ positions: bad })).status, 400, JSON.stringify(bad));
  assert.equal((await put({ status: "coming_soon" })).status, 200);
  assert.equal((await Region.findOne()).positions.length, 1, "kept by another change");
  await put({ cities: ["Okara"] });
  assert.equal((await Region.findOne()).positions.length, 0, "gone with its city");
});

const line = { fullName: "Ali", phone: "03001234567", province: "Punjab", city: "Renala Khurd", addressLine: "Village 7-1-AL, Akhtarabad, near Renala Khurd" };

test("an address: a listed city of its province, a readable line, its position and how it was entered", async (t) => {
  if (skip(t)) return;
  await reset();
  const user = { id: String(oid()) };
  const add = (over) => run(address.addAddress, { user, body: { ...line, ...over } });
  const ok = await add({ coords: { latitude: 30.92, longitude: 73.68 }, source: "live" });
  assert.equal(ok.status, 201);
  assert.deepEqual([ok.body.data.city, ok.body.data.source, ok.body.data.coords], ["Renala Khurd", "live", { latitude: 30.92, longitude: 73.68 }]);
  const cases = [[{ city: "Karachi" }, "city"], [{ province: "Sindh" }, "city"], [{ province: "Nowhere" }, "province"], [{ addressLine: "XW2+XM2" }, "addressLine"]];
  for (const [over, field] of cases) {
    const r = await add(over);
    assert.deepEqual([r.status, r.body.field], [400, field]);
  }
  assert.equal(await Address.countDocuments({ user: user.id }), 1);
  assert.equal((await Address.findOne({ user: user.id })).isPrimary, true, "a refused address changes nothing");
});

test("updating: no partial or wrong place, and an old address stays editable", async (t) => {
  if (skip(t)) return;
  await reset();
  const user = { id: String(oid()) };
  const old = await Address.create({ ...line, user: user.id, city: "Old Name", coords: { latitude: 30.9, longitude: 73.6 } });
  const put = (body) => run(address.updateAddress, { user, params: { id: String(old._id) }, body });
  assert.equal((await put({ ...line, city: "Old Name", phone: "03111234567" })).status, 200);
  assert.equal((await put({ city: "Karachi" })).status, 400);
  assert.equal((await Address.findById(old._id)).city, "Old Name");
  const moved = await put({ province: "Sindh", city: "Karachi", addressLine: "Block 5, Clifton", source: "manual" });
  assert.deepEqual([moved.body.data.province, moved.body.data.city, moved.body.data.source, moved.body.data.coords], ["Sindh", "Karachi", "manual", { latitude: null, longitude: null }]);
  assert.equal((await put({ phone: "03221234567" })).body.data.source, "manual");
  assert.equal((await run(address.updateAddress, { user: { id: String(oid()) }, params: { id: String(old._id) }, body: line })).status, 404);
});

test("a donor: the same rule, and a position never stays from another place", async (t) => {
  if (skip(t)) return;
  await reset();
  const user = { id: String(oid()) };
  const donor = { fullName: "Donor", age: 30, gender: "male", bloodType: "O+", mobileNumber: "03112222222", province: "Punjab", district: "Renala Khurd", location: { latitude: 30.92, longitude: 73.68 } };
  assert.equal((await run(registerAsDonor, { user, body: { ...donor, district: "Karachi" } })).body.field, "city");
  assert.equal((await run(registerAsDonor, { user, body: donor })).status, 201);
  const put = (body) => run(updateDonorProfile, { user, body });
  assert.equal((await put({ province: "Sindh" })).status, 400);
  assert.equal((await put({ fullName: "Donor B" })).status, 200);
  assert.ok((await Donor.findOne({ userId: user.id })).geo.coordinates);
  assert.equal((await put({ province: "Sindh", district: "Karachi" })).status, 200);
  const saved = await Donor.findOne({ userId: user.id });
  assert.deepEqual([saved.district, saved.location.latitude, saved.geo?.coordinates?.length ?? 0], ["Karachi", null, 0]);
});

test("a phone number must look like one, and a refused address leaves the primary one alone", async (t) => {
  if (skip(t)) return;
  await reset();
  const user = { id: String(oid()) };
  const add = (over) => run(address.addAddress, { user, body: { ...line, ...over } });
  const first = (await add({})).body.data._id;
  for (const phone of ["0311", "call me", "+92 "]) {
    const r = await add({ phone });
    assert.deepEqual([r.status, r.body.field], [400, "phone"], phone);
  }
  assert.equal((await Address.findById(first)).isPrimary, true);
  const second = (await add({ phone: "+92 300 1234567" })).body.data._id;
  assert.deepEqual((await Address.find({ user: user.id, isPrimary: true })).map((a) => String(a._id)), [second]);
  const put = (body) => run(address.updateAddress, { user, params: { id: first }, body });
  assert.equal((await put({ phone: "12" })).body.field, "phone");
  // Saved before this rule: its other parts can still be edited
  await Address.updateOne({ _id: first }, { $set: { phone: "0311" } });
  assert.equal((await put({ ...line, phone: "0311", fullName: "Ali B" })).status, 200);
});

test("a new address that can't be stored doesn't take the primary mark from the others", async (t) => {
  if (skip(t)) return;
  await reset();
  const user = { id: String(oid()) };
  const add = () => run(address.addAddress, { user, body: line });
  const first = (await add()).body.data._id;
  t.mock.method(Address.prototype, "save", async () => { throw new Error("down"); });
  assert.equal((await add()).status, 500);
  assert.equal((await Address.findById(first)).isPrimary, true);
});

test("a donor's name, number and blood group are checked when they change", async (t) => {
  if (skip(t)) return;
  await reset();
  const user = { id: String(oid()) };
  await run(registerAsDonor, { user, body: { fullName: "Donor", age: 30, gender: "Male", bloodType: "O+", mobileNumber: "0311", province: "Punjab", district: "Renala Khurd" } });
  const put = (body, headers = {}) => run(updateDonorProfile, { user, body, headers });
  for (const [body, field] of [[{ fullName: "  " }, "fullName"], [{ mobileNumber: "+92 3" }, "mobileNumber"], [{ mobileNumber: "" }, "mobileNumber"], [{ bloodType: "C+" }, "bloodType"], [{ bloodType: "" }, "bloodType"]]) {
    const r = await put(body);
    assert.deepEqual([r.status, r.body.field], [400, field], JSON.stringify(body));
  }
  assert.match((await put({ bloodType: "C+" }, { "x-lang": "ur" })).body.message, /بلڈ گروپ/);
  // The number saved at registration is sent back unchanged by older app versions
  assert.equal((await put({ fullName: "Donor B", mobileNumber: "0311", bloodType: "A-" })).status, 200);
  const saved = await Donor.findOne({ userId: user.id });
  assert.deepEqual([saved.fullName, saved.bloodType, saved.district], ["Donor B", "A-", "Renala Khurd"]);
  assert.equal((await put({ visibilityScope: "nearby" })).status, 200, "other settings go through the same address");
});
