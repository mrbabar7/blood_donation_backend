// Real MongoDB: old requests and cards in one collection. Counts, lists, Seekability and
// the Admin numbers must see the right rows. Skipped when no MongoDB binary is available.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
let mongod = null;
let mongoose = null;
let skipReason = null;
let M = {};
let svc = null;

test.before(async () => {
  try {
    mongod = await require("mongodb-memory-server-core").MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${(err && err.message) || err}`.slice(0, 200);
    return;
  }
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "earlier" });
  M = { ...require("../models/formModel"), Address: require("../models/addressModel"), DonationLog: require("../models/donationLogModel") };
  await Promise.all([M.Donor.syncIndexes(), M.DonationRequest.syncIndexes()]);
  const { createRequestLifecycleService } = require("../services/requestLifecycle/service");
  const { createMongoRepo } = require("../services/requestLifecycle/repo");
  svc = createRequestLifecycleService({ repo: createMongoRepo(), inApp: { recordOnce: async () => ({ created: false, id: null }) } });
});
test.after(async () => {
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});
const skip = (t) => (skipReason ? (t.skip(skipReason), true) : false);
const oid = () => new (require("mongoose").Types.ObjectId)();
const call = async (handler, req) => {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = JSON.parse(JSON.stringify(b)); return this; }, set() { return this; } };
  await handler({ query: {}, params: {}, body: {}, headers: {}, ...req }, res);
  return res;
};
async function seeker() {
  const id = oid();
  await M.Address.create({ user: id, isPrimary: true, fullName: "Seeker", phone: "03001111111", province: "Punjab", city: "Lahore", addressLine: "1 Road" });
  return String(id);
}
const donor = async () => {
  const d = await M.Donor.create({ userId: oid(), fullName: "Donor", age: 30, gender: "male", bloodType: "O+", mobileNumber: "03112222222", province: "Punjab", district: "Lahore", isAvailable: true });
  return { id: String(d._id), userId: String(d.userId) };
};
const old = async (s, d, status, extra = {}) =>
  M.DonationRequest.create({ seekerId: s, donorId: d.id, status, requestedBloodType: "O+", seekerName: "S", seekerPhone: "0300", seekerLocation: { province: "Punjab", city: "Lahore", addressLine: "x" }, ...extra });
const send = async (s, d) => {
  const r = await svc.createSimpleRequest({ seekerUserId: s, body: { donorId: d.id, bloodGroup: "O+" } });
  assert.equal(r.ok, true, r.code);
  return r.card;
};
const complete = async (s, d) => {
  const c = await send(s, d);
  for (const [u, a] of [[d.userId, "accept"], [d.userId, "choose"], [s, "confirm_arrangement"], [d.userId, "donation_started"], [s, "mark_complete"]]) {
    const r = await svc.act({ userId: u, cardId: c.id, action: a });
    assert.equal(r.ok, true, `${a} ${r.code} ${r.reason || ""}`);
  }
  return c;
};

test("open cards count for Seekability and suggestions; old open requests don't", async (t) => {
  if (skip(t)) return;
  const d = await donor();
  await send(await seeker(), d);
  await send(await seeker(), d);
  await old(await seeker(), d, "pending");
  const { attachLifecycleState } = require("../services/requestLifecycle/discovery");
  const [seen] = await attachLifecycleState(String(oid()), [await M.Donor.findById(d.id).lean()]);
  assert.equal(seen.lifecycle.pending, 2);
  assert.equal(seen.lifecycle.seekability, 80);
  const suggestions = await svc.suggestDonors({ seekerUserId: await seeker(), query: { bloodGroup: "O+", city: "Lahore", province: "Punjab" } });
  assert.equal(suggestions.donors.find((x) => x._id === d.id).lifecycle.seekability, 80);
});

test("an old open request never blocks a new one; both are in the right tab; a hidden one stays hidden", async (t) => {
  if (skip(t)) return;
  const s = await seeker();
  const d = await donor();
  await M.Donor.updateOne({ _id: d.id }, { $set: { activeDonationRequestId: oid() } });
  const o = await old(s, d, "locked");
  await old(s, d, "expired", { seekerHiddenAt: new Date() });
  await complete(s, d);
  const h = await svc.listCards({ userId: s, query: { role: "seeker", tab: "history" } });
  assert.deepEqual(h.items.map((v) => v.final.status).sort(), ["completed_seeker_confirmed", "earlier_closed"]);
  assert.equal(h.items.find((v) => v.earlier).donor.name, "Donor");
  const asDonor = await svc.listCards({ userId: d.userId, query: { role: "donor", tab: "history" } });
  assert.equal(asDonor.total, 3);
  assert.equal((await svc.hideFromMyList({ userId: s, cardId: String(o._id) })).ok, true);
  assert.equal((await svc.listCards({ userId: s, query: { role: "seeker", tab: "history" } })).total, 1);
  assert.equal((await M.DonationRequest.findById(o._id).lean()).status, "locked");
});

test("public stats and the Admin dashboard count completed donations of both kinds", async (t) => {
  if (skip(t)) return;
  await M.DonationRequest.deleteMany({});
  const s = await seeker();
  const d = await donor();
  await old(s, d, "completed", { completedAt: new Date() });
  await old(s, d, "pending");
  await complete(s, d);
  await send(s, await donor());
  const stats = (await call(require("../controllers/statsController").getPlatformStats, {})).body;
  assert.equal(stats.livesSupported, 2);
  const dash = await require("../controllers/admin/dashboardController")._internals.computeDashboard();
  assert.equal(dash.kpis.activeRequests, 1, "only the open card");
  assert.deepEqual(dash.requestOutcomes, { completed: 50, pending: 25, rejected: 0 });
  assert.equal(dash.activity.filter((a) => /request fulfilled/.test(a.text)).length, 2);
  assert.ok(Number.isFinite(dash.kpis.avgResponseSeconds));
  const requests = require("../controllers/admin/lifecycleRequestsController");
  assert.equal((await call(requests.listV2Requests, { query: { filter: "all" } })).body.pagination.total, 2);
  const earlier = (await call(requests.listV2Requests, { query: { filter: "earlier" } })).body;
  assert.equal(earlier.pagination.total, 2);
  const detail = await call(requests.getV2RequestDetail, { params: { id: earlier.requests[0].id } });
  assert.equal(detail.code, 200);
  assert.equal(detail.body.request.engine, "earlier");
});

test("the donor profile shows this seeker's open request and counts old and new ratings", async (t) => {
  if (skip(t)) return;
  const s = await seeker();
  const d = await donor();
  await old(await seeker(), d, "completed", { completedAt: new Date(), isRated: true, rating: 5 });
  const c = await send(s, d);
  const { getDonorDetailsForSeeker } = require("../controllers/seekerController/getDonorDetailsForSeeker");
  const get = async () => {
    const r = await call(getDonorDetailsForSeeker, { user: { id: s }, params: { donorId: d.id } });
    assert.equal(r.code, 200, JSON.stringify(r.body));
    return r.body.donor || r.body.data || r.body;
  };
  let p = await get();
  assert.equal(p.lifecycle.openCardId, c.id);
  assert.equal(p.mobileNumber, null);
  await svc.act({ userId: d.userId, cardId: c.id, action: "accept" });
  await svc.act({ userId: d.userId, cardId: c.id, action: "choose" });
  assert.equal((await get()).mobileNumber, null);
  await svc.act({ userId: s, cardId: c.id, action: "confirm_arrangement" });
  p = await get();
  assert.equal(p.mobileNumber, "03112222222", "from Arrangement Confirmed");
});

test("merging donors is refused while the removed account has an open card", async (t) => {
  if (skip(t)) return;
  const [keep, remove] = [await donor(), await donor()];
  const c = await send(await seeker(), remove);
  const { mergeDonors } = require("../controllers/admin/fraudController");
  const r = await call(mergeDonors, { admin: { _id: oid(), name: "A" }, body: { keepId: keep.id, removeId: remove.id } });
  assert.equal(r.code, 409);
  assert.ok(await M.Donor.exists({ _id: remove.id }));
  assert.equal(String((await M.DonationRequest.findById(c.id).lean()).donorId), remove.id);
});

test("startup clears only the old deletion date", async (t) => {
  if (skip(t)) return;
  const r = await old(await seeker(), await donor(), "rejected");
  await M.DonationRequest.collection.updateOne({ _id: r._id }, { $set: { expireAt: new Date(Date.now() + 86400000) } });
  const before = await M.DonationRequest.findById(r._id).lean();
  const { keepForever } = require("../services/requestLifecycle/earlierRequests");
  assert.equal(await keepForever(), 1);
  assert.equal(await keepForever(), 0);
  const after = await M.DonationRequest.findById(r._id).lean();
  assert.equal(after.expireAt, null);
  assert.equal(after.status, before.status);
});

test("a completed card can be rated once; ratings sent together both count", async (t) => {
  if (skip(t)) return;
  const d = await donor();
  await M.Donor.updateOne({ _id: d.id }, { rating: 4, totalRatings: 1 });
  const s = await seeker();
  const open = await send(s, d);
  assert.equal((await svc.rateDonor({ userId: s, cardId: open.id, stars: 5 })).code, "NOT_COMPLETED");
  await svc.act({ userId: s, cardId: open.id, action: "cancel_request" });
  const { id } = await complete(s, d);
  assert.equal((await svc.getCard({ userId: s, cardId: id })).card.rating.stars, null);
  assert.equal((await svc.getCard({ userId: d.userId, cardId: id })).card.rating, null, "the donor is not asked");
  for (const stars of [0, 6, 2.5, NaN]) assert.equal((await svc.rateDonor({ userId: s, cardId: id, stars })).code, "INVALID_RATING");
  assert.equal((await svc.rateDonor({ userId: d.userId, cardId: id, stars: 5 })).code, "NOT_FOUND");
  const both = await Promise.all([1, 2].map(() => svc.rateDonor({ userId: s, cardId: id, stars: 5 })));
  assert.deepEqual(both.map((r) => r.code || "ok").sort(), ["ALREADY_RATED", "ok"]);
  const { createMongoRepo } = require("../services/requestLifecycle/repo");
  await Promise.all([createMongoRepo().addDonorRating(d.id, 3), createMongoRepo().addDonorRating(d.id, 4)]);
  const after = await M.Donor.findById(d.id).lean();
  assert.deepEqual([after.totalRatings, after.rating], [4, 4]);
  assert.equal((await svc.getCard({ userId: s, cardId: id })).card.rating.stars, 5);
});
