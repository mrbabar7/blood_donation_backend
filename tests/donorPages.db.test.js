// The paged list of donors to ask (services/requestLifecycle/donorPages.js) on a real
// MongoDB: who is listed, the order, the pages and the work a page takes. Skipped with
// the reason when no MongoDB binary is available.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { parseCount, encodeCursor, decodeCursor, donorFilter, tierPipeline, readTier, DEFAULT_COUNT, MAX_COUNT } = require("../services/requestLifecycle/donorPages");

let mongod = null;
let mongoose = null;
let skipReason = null;
let Donor = null;
let svc = null;
let repo = null;

test.before(async () => {
  try {
    mongod = await require("mongodb-memory-server-core").MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${(err && err.message) || err}`.slice(0, 200);
    return;
  }
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "pages" });
  const M = require("../models/formModel");
  Donor = M.Donor;
  await Promise.all([M.Donor.syncIndexes(), M.DonationRequest.syncIndexes()]);
  const { createRequestLifecycleService } = require("../services/requestLifecycle/service");
  repo = require("../services/requestLifecycle/repo").createMongoRepo();
  svc = createRequestLifecycleService({ repo, inApp: { recordOnce: async () => ({ created: false, id: null }) } });
});
test.after(async () => {
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});
const skip = (t) => (skipReason ? (t.skip(skipReason), true) : false);
const oid = () => new (require("mongoose").Types.ObjectId)();
async function seeker() {
  const id = oid();
  await require("../models/addressModel").create({ user: id, isPrimary: true, fullName: "Seeker", phone: "03001111111", province: "Punjab", city: "Lahore", addressLine: "1 Road" });
  return String(id);
}
const base = (over) => ({ userId: oid(), fullName: "Donor", age: 30, gender: "male", bloodType: "O+", mobileNumber: "03112222222", province: "Punjab", district: "Lahore", isAvailable: true, ...over });
const donor = async (fullName, over = {}) => String((await Donor.create(base({ fullName, ...over })))._id);
const send = async (s, donorId, bloodGroup = "O+") => {
  const r = await svc.createSimpleRequest({ seekerUserId: s, body: { donorId, bloodGroup } });
  assert.equal(r.ok, true, r.code);
  return r.card;
};
async function readAll(seekerUserId, query, count = 3) {
  const out = [];
  let cursor;
  let pages = 0;
  do {
    const r = await svc.suggestDonors({ seekerUserId, query: { ...query, count, ...(cursor ? { cursor } : {}) } });
    assert.equal(r.ok, true, r.code);
    assert.ok(r.donors.length <= count);
    if (pages === 0) out.total = r.total;
    out.push(...r.donors);
    cursor = r.nextCursor;
    pages += 1;
  } while (cursor);
  return out;
}

test("page size: 10 by default, never more than 20", () => {
  assert.deepEqual([parseCount(undefined), parseCount("abc"), parseCount("7"), parseCount("0"), parseCount("5000")], [DEFAULT_COUNT, DEFAULT_COUNT, 7, 1, MAX_COUNT]);
  assert.deepEqual([DEFAULT_COUNT, MAX_COUNT], [10, 20]);
});

test("a cursor fits only the list it came from", () => {
  const spec = { seekerUserId: "s", bloodGroup: "O+", city: "Lahore", province: "Punjab" };
  const cursor = encodeCursor(spec, { tier: 1, open: 2, name: "علی", id: "abc" });
  assert.deepEqual(decodeCursor(spec, cursor), { tier: 1, open: 2, name: "علی", id: "abc" });
  assert.equal(decodeCursor(spec, ""), null);
  for (const other of [{ bloodGroup: "A+" }, { city: "Multan" }, { province: "Sindh" }, { seekerUserId: "x" }]) assert.equal(decodeCursor({ ...spec, ...other }, cursor), undefined);
  assert.equal(decodeCursor(spec, "%%%"), undefined);
  assert.equal(decodeCursor(spec, Buffer.from('{"v":1}').toString("base64url")), undefined);
});

test("city first, fewest open requests first, then name; every donor once over the pages", async (t) => {
  if (skip(t)) return;
  const me = await seeker();
  const names = ["Farah", "Bilal", "Danish", "Asad", "Ehsan", "Chand"];
  const id = {};
  for (const n of names) id[n] = await donor(n, { bloodType: "A+" });
  id.Zain = await donor("Zain", { bloodType: "A+", district: " lahore " }); // stray spaces and case
  for (const n of ["Multan B", "Multan A"]) id[n] = await donor(n, { bloodType: "A+", district: "Multan" });
  await donor("Karachi", { bloodType: "A+", province: "Sindh", district: "Karachi" }); // another province
  for (const s of [await seeker(), await seeker()]) await send(s, id.Asad, "A+");
  await send(await seeker(), id.Bilal, "A+");
  await send(await seeker(), id["Multan A"], "A+");
  const expected = ["Chand", "Danish", "Ehsan", "Farah", "Zain", "Bilal", "Asad", "Multan B", "Multan A"];
  for (const count of [1, 2, 3, 4, 20]) {
    const all = await readAll(me, { bloodGroup: "A+", city: "Lahore", province: "Punjab" }, count);
    assert.deepEqual(all.map((d) => d.fullName), expected, `pages of ${count}`);
    assert.equal(all.total, expected.length);
  }
  const all = await readAll(me, { bloodGroup: "A+", city: "Lahore", province: "Punjab" });
  assert.deepEqual(all.find((d) => d.fullName === "Asad").lifecycle, { openCardId: null, rejectionBlockUntil: null, pending: 2, accepted: 0, open: 2, seekability: 80 });
  assert.doesNotMatch(JSON.stringify(all), /mobileNumber|latitude|userId/);
});

test("donors joining, leaving or becoming busy between two pages never repeat or hide others", async (t) => {
  if (skip(t)) return;
  const me = await seeker();
  const ids = [];
  for (let i = 0; i < 8; i += 1) ids.push(await donor(`B${i}`, { bloodType: "B+" }));
  const query = { bloodGroup: "B+", city: "Lahore", province: "Punjab" };
  const first = await svc.suggestDonors({ seekerUserId: me, query: { ...query, count: 4 } });
  await donor("A early", { bloodType: "B+" }); // sorts before the page already read
  await Donor.updateOne({ _id: ids[1] }, { isSuspended: true }); // was on that page
  const rest = await svc.suggestDonors({ seekerUserId: me, query: { ...query, count: 20, cursor: first.nextCursor } });
  assert.deepEqual([...first.donors, ...rest.donors].map((d) => d.fullName), ["B0", "B1", "B2", "B3", "B4", "B5", "B6", "B7"]);
});

test("the list holds exactly the donors the server would accept a request for", async (t) => {
  if (skip(t)) return;
  const { check } = require("../services/requestLifecycle/requestability");
  const Block = require("../models/blockModel");
  const me = await seeker();
  const soon = new Date(Date.now() + 5 * 864e5);
  const past = new Date(Date.now() - 864e5);
  const make = async (n, over = {}) => {
    const id = await donor(n, { bloodType: "AB+", ...over });
    // Server-managed fields are never taken from a new document
    await Donor.updateOne({ _id: id }, { $set: over });
    return id;
  };
  const near = { latitude: 31.52, longitude: 74.35 };
  await make("Free");
  await make("Switch on", { availabilitySwitch: true, isAvailable: false });
  await make("Rest ended", { availabilitySwitch: true, isAvailable: false, nextAvailableDate: past });
  await make("Switch off", { availabilitySwitch: false });
  await make("Old switch off", { isAvailable: false });
  await make("Resting", { nextAvailableDate: soon });
  await make("Restricted", { requestRestrictedUntil: soon });
  await make("Suspended", { isSuspended: true });
  await make("Committed", { commitmentCardId: oid() });
  await make("Own account", { userId: new mongoose.Types.ObjectId(me) });
  const blocked = await make("Blocked");
  const blockedBy = await make("Blocked me");
  const userOf = async (id) => (await Donor.findById(id)).userId;
  await Block.create({ blockerId: me, blockedId: await userOf(blocked) });
  await Block.create({ blockerId: await userOf(blockedBy), blockedId: me });
  await send(me, await make("Already asked"), "AB+");
  const refuser = await make("Declined today");
  const card = await send(me, refuser, "AB+");
  assert.equal((await svc.act({ userId: String(await userOf(refuser)), cardId: card.id, action: "cant_help_now" })).ok, true);
  // Not refused by the server, but not for this list
  await make("Hidden", { visibilityScope: "hidden" });
  await make("Not public", { appearsInPublicSearch: false });
  await make("Compensation", { donorType: "COMPENSATION" });
  await make("Blacklisted", { isBlacklisted: true });
  await make("Nearby, close", { visibilityScope: "nearby", location: near });
  await make("Nearby, far", { visibilityScope: "nearby", location: { latitude: 24.86, longitude: 67.01 } });
  await make("Nearby, same district", { visibilityScope: "nearby" });
  await make("Nearby, elsewhere", { visibilityScope: "nearby", district: "Multan" });

  const address = await require("../models/addressModel").create({ user: me, fullName: "S", phone: "03001111111", province: "Punjab", city: "Lahore", addressLine: "2 Road", coords: near });
  const listed = (await readAll(me, { bloodGroup: "AB+", addressId: String(address._id) })).map((d) => d.fullName).sort();
  assert.deepEqual(listed, ["Free", "Nearby, close", "Nearby, same district", "Rest ended", "Switch on"]);
  const hiddenFromLists = new Set(["Hidden", "Not public", "Compensation", "Blacklisted", "Nearby, far", "Nearby, elsewhere"]);
  for (const d of await Donor.find({ bloodType: "AB+" }).lean()) {
    if (hiddenFromLists.has(d.fullName)) continue;
    const verdict = await check(repo, { seekerUserId: me, donorId: d._id });
    assert.equal(listed.includes(d.fullName), verdict.ok, `${d.fullName}: ${verdict.code || "ok"}`);
  }
});

test("a page of free donors stops early on the index instead of reading every donor", async (t) => {
  if (skip(t)) return;
  const many = Array.from({ length: 3000 }, (_, i) => base({ fullName: `Many ${String(i).padStart(4, "0")}`, bloodType: "O-", district: i % 2 ? "Lahore" : "Multan", appearsInPublicSearch: true, visibilityScope: "city" }));
  await Donor.collection.insertMany(many);
  const spec = { seekerUserId: String(oid()), bloodGroup: "O-", city: "Lahore", province: "Punjab", near: {}, now: new Date() };
  const step = { after: null, take: 11, cards: "donationrequests" };
  const pipeline = tierPipeline(0, spec, donorFilter(spec), step);
  const plan = JSON.stringify(await Donor.collection.aggregate(pipeline).explain("queryPlanner"));
  assert.match(plan, /bloodType_1_fullName_1__id_1/);
  assert.doesNotMatch(plan, /COLLSCAN/);
  // What the server really read for the page (explain would run the whole scan)
  const read = async () => (await mongoose.connection.db.admin().serverStatus()).metrics.queryExecutor.scannedObjects;
  const before = await read();
  assert.equal((await readTier((p) => Donor.aggregate(p), 0, spec, donorFilter(spec), step)).length, 11);
  const docs = (await read()) - before;
  assert.ok(docs < 100, `read ${docs} of 3000 donors for a page of 10`);
  // A donor list this long still pages without a gap
  const first = await svc.suggestDonors({ seekerUserId: spec.seekerUserId, query: { bloodGroup: "O-", city: "Lahore", province: "Punjab" } });
  assert.equal(first.donors.length, 10);
  assert.equal(first.total, null, "more donors than are worth counting");
});
