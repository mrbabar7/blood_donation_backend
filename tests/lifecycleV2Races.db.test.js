// Real-MongoDB race and concurrency tests of the new Request Lifecycle (Phase 1):
// the Commitment Lock, the Unit claim, compare-and-set on the card version, the
// one-open-card-per-pair index, idempotent notifications and history, and
// cross-engine rules (TB-1, TB-3). Uses mongodb-memory-server (a real mongod).
//
// Needs the MongoDB binary. When it can't be downloaded (network policy) every
// test is skipped with the reason, never reported as passed.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

let mongod = null;
let mongoose = null;
let skipReason = null;
let M = {};
let svc = null;
let now = Date.UTC(2026, 11, 21, 6, 0, 0);

test.before(async () => {
  try {
    const { MongoMemoryServer } = require("mongodb-memory-server-core");
    mongod = await MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${(err && err.message) || err}`.slice(0, 200);
    return;
  }
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "lc2race" });
  const form = require("../models/formModel");
  M = {
    Donor: form.Donor,
    DonationRequest: form.DonationRequest,
    Address: require("../models/addressModel"),
    RequestUnit: require("../models/requestUnitModel"),
    BloodRequest: require("../models/bloodRequestModel"),
    RequestEvent: require("../models/requestEventModel"),
    Notification: require("../models/notificationModel"),
  };
  for (const m of Object.values(M)) await m.syncIndexes();
  const { createRequestLifecycleService } = require("../services/requestLifecycle/service");
  const { createMongoRepo } = require("../services/requestLifecycle/repo");
  const inApp = require("../services/requestLifecycle/inApp");
  svc = createRequestLifecycleService({
    repo: createMongoRepo(),
    inApp,
    push: { pushTo: async () => true, emitInApp: () => {} },
    clock: () => new Date(now),
  });
});

test.after(async () => {
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const oid = () => new (require("mongoose").Types.ObjectId)();
const skip = (t) => {
  if (skipReason) {
    t.skip(skipReason);
    return true;
  }
  return false;
};

async function seeker() {
  const id = oid();
  await M.Address.create({ user: id, isPrimary: true, fullName: "Seeker", phone: "03001111111", province: "Punjab", city: "Lahore", addressLine: "1 Road" });
  return String(id);
}
async function donor() {
  const userId = oid();
  const d = await M.Donor.create({ userId, fullName: "Donor", age: 30, gender: "male", bloodType: "O+", mobileNumber: "03112222222", province: "Punjab", district: "Lahore", isAvailable: true });
  return { id: String(d._id), userId: String(userId) };
}
const create = (seekerUserId, donorId) => svc.createSimpleRequest({ seekerUserId, body: { donorId, bloodGroup: "O+", validity: { hours: 72 } } });
const act = (userId, cardId, action, version) => svc.act({ userId, cardId, action, body: version == null ? {} : { version } });
const card = (id) => M.DonationRequest.findById(id).lean();

test("Commitment Lock: one donor chooses two seekers at the same instant; exactly one wins", async (t) => {
  if (skip(t)) return;
  const d = await donor();
  const [s1, s2] = [await seeker(), await seeker()];
  const a = await create(s1, d.id);
  const b = await create(s2, d.id);
  assert.ok(a.ok && b.ok);
  assert.ok((await act(d.userId, a.card.id, "accept")).ok);
  assert.ok((await act(d.userId, b.card.id, "accept")).ok);
  const results = await Promise.all([act(d.userId, a.card.id, "choose"), act(d.userId, b.card.id, "choose")]);
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results.map((r) => r.code)));
  const winner = results[0].ok ? a.card.id : b.card.id;
  const loser = winner === a.card.id ? b.card.id : a.card.id;
  assert.equal(String((await M.Donor.findById(d.id).lean()).commitmentCardId), winner);
  assert.equal((await card(winner)).lc.stage, "seeker_selected");
  const l = (await card(loser)).lc;
  assert.equal(l.stage, "accepted");
  assert.deepEqual(l.holdReasons, ["donor_busy"], "the other card is held, not chosen");
});

test("Unit claim: two candidates for one Unit choose at the same instant; exactly one wins", async (t) => {
  if (skip(t)) return;
  const s = await seeker();
  const [d1, d2] = [await donor(), await donor()];
  const a = await create(s, d1.id);
  const b = await svc.addDonor({ seekerUserId: s, requestId: a.request.id, body: { donorId: d2.id } });
  assert.ok(b.ok, b.code);
  await act(d1.userId, a.card.id, "accept");
  await act(d2.userId, b.card.id, "accept");
  const results = await Promise.all([act(d1.userId, a.card.id, "choose"), act(d2.userId, b.card.id, "choose")]);
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results.map((r) => r.code)));
  const unit = await M.RequestUnit.findById(a.card.unitId).lean();
  assert.equal(unit.state, "in_progress");
  const winner = results[0].ok ? a.card.id : b.card.id;
  assert.equal(String(unit.committedCardId), winner);
  // the loser's donor holds no Lock
  const loserDonor = results[0].ok ? d2 : d1;
  assert.equal((await M.Donor.findById(loserDonor.id).lean()).commitmentCardId, null);
});

test("compare-and-set: Accept and Cancel Request on the same version; the first final event wins, the other gets REQUEST_CHANGED", async (t) => {
  if (skip(t)) return;
  const s = await seeker();
  const d = await donor();
  const a = await create(s, d.id);
  const v = a.card.version;
  const results = await Promise.all([act(d.userId, a.card.id, "accept", v), act(s, a.card.id, "cancel_request", v)]);
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results.map((r) => r.code)));
  const loser = results.find((r) => !r.ok);
  assert.equal(loser.code, "REQUEST_CHANGED");
  assert.ok(loser.card, "the refusal carries the live card");
  const c = (await card(a.card.id)).lc;
  assert.equal(c.version, v + 1, "exactly one write");
});

test("ten parallel identical taps apply once", async (t) => {
  if (skip(t)) return;
  const s = await seeker();
  const d = await donor();
  const a = await create(s, d.id);
  const results = await Promise.all(Array.from({ length: 10 }, () => act(d.userId, a.card.id, "accept", a.card.version)));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal((await M.RequestEvent.countDocuments({ requestId: a.card.id, type: "v2_accept" })), 1);
});

test("one open card per seeker-donor pair: parallel sends create one card", async (t) => {
  if (skip(t)) return;
  const s = await seeker();
  const d = await donor();
  const results = await Promise.all(Array.from({ length: 5 }, () => create(s, d.id)));
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results.map((r) => r.code)));
  assert.equal(await M.DonationRequest.countDocuments({ engine: "v2", seekerId: s, donorId: d.id }), 1);
  // once the card is final the pair can be requested again
  const okOne = results.find((r) => r.ok);
  await act(s, okOne.card.id, "cancel_request");
  now += 60 * 1000;
  assert.ok((await create(s, d.id)).ok);
});

test("In-App notifications and history: retries never duplicate a row", async (t) => {
  if (skip(t)) return;
  const inApp = require("../services/requestLifecycle/inApp");
  const u = oid();
  const rs = await Promise.all(Array.from({ length: 8 }, () => inApp.recordOnce({ userId: u, eventKey: "v2:x:accepted:v1", title: "t", message: "m" })));
  assert.equal(rs.filter((r) => r.created).length, 1);
  assert.equal(await M.Notification.countDocuments({ userId: u, eventKey: "v2:x:accepted:v1" }), 1);
  const { createMongoRepo } = require("../services/requestLifecycle/repo");
  const repo = createMongoRepo();
  const rid = oid();
  const ev = { requestId: rid, type: "v2_test", actorRole: "system", at: new Date(), eventKey: `k-${rid}` };
  const writes = await Promise.all(Array.from({ length: 6 }, () => repo.appendEvent({ ...ev })));
  assert.equal(writes.filter(Boolean).length, 1);
  await assert.rejects(M.RequestEvent.updateOne({ requestId: rid }, { $set: { type: "x" } }), /append-only/);
});

test("engine separation (TB-1): legacy queries never see new cards; the opt-in does", async (t) => {
  if (skip(t)) return;
  const s = await seeker();
  const d = await donor();
  await create(s, d.id);
  assert.equal(await M.DonationRequest.countDocuments({ seekerId: s }), 0);
  assert.equal((await M.DonationRequest.find({ donorId: d.id }).lean()).length, 0);
  assert.equal(await M.DonationRequest.countDocuments({ seekerId: s }).setOptions({ includeLifecycleV2: true }), 1);
  assert.equal(await M.DonationRequest.countDocuments({ engine: "v2", seekerId: s }), 1);
});

test("legacy History and Active never list or count new-engine cards; the switch does not change that", async (t) => {
  if (skip(t)) return;
  const { SEEKER_TABS, DONOR_TABS } = require("../utils/requestPagination");
  const { getMyRequests } = require("../controllers/seekerController/getMyRequests");
  const { userHasLifecycleRequests, anyLifecycleRequests } = require("../services/requestLifecycle/existingRequests");
  const s = await seeker();
  const d = await donor();
  await create(s, d.id);
  const old = { seekerId: s, donorId: d.id, requestedBloodType: "O+", seekerName: "S", seekerPhone: "0300", seekerLocation: { province: "Punjab", city: "Lahore", addressLine: "x" } };
  await M.DonationRequest.collection.insertOne({ ...old, seekerId: new (require("mongoose").Types.ObjectId)(s), donorId: new (require("mongoose").Types.ObjectId)(d.id), status: "completed", seekerHiddenAt: null, createdAt: new Date(now) });
  for (const tab of [SEEKER_TABS.history, SEEKER_TABS.active]) {
    const rows = await M.DonationRequest.find({ seekerId: s, ...tab.count }).lean();
    assert.ok(rows.every((r) => r.status !== "lifecycle_v2"));
  }
  assert.equal(await M.DonationRequest.countDocuments({ donorId: d.id, ...DONOR_TABS.history.count }), 1);

  const prev = process.env.REQUEST_LIFECYCLE_V2;
  for (const sw of ["on", "off"]) {
    process.env.REQUEST_LIFECYCLE_V2 = sw;
    const res = { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await getMyRequests({ user: { id: s }, query: { tab: "history" } }, res);
    assert.equal(res.code, 200);
    assert.deepEqual(res.body.requests.map((r) => r.status), ["completed"], `switch ${sw}`);
    assert.equal(res.body.counts.history, 1);
  }
  if (prev === undefined) delete process.env.REQUEST_LIFECYCLE_V2;
  else process.env.REQUEST_LIFECYCLE_V2 = prev;

  // Both people of the new-engine request are recognised, a stranger is not
  assert.equal(await userHasLifecycleRequests(s), true);
  assert.equal(await userHasLifecycleRequests(d.userId), true);
  assert.equal(await userHasLifecycleRequests(String(oid())), false);
  assert.equal(await anyLifecycleRequests(), true);
});

test("cross-engine Lock (TB-3): a legacy commitment blocks Choose; a new-engine Lock blocks the legacy claim", async (t) => {
  if (skip(t)) return;
  const s = await seeker();
  const d = await donor();
  const a = await create(s, d.id);
  await act(d.userId, a.card.id, "accept");
  await M.Donor.updateOne({ _id: d.id }, { $set: { activeDonationRequestId: oid() } });
  const r = await act(d.userId, a.card.id, "choose");
  assert.equal(r.ok, false);
  assert.equal((await card(a.card.id)).lc.stage, "accepted");
  // the other way: the legacy mutex claim filter refuses a donor with a new-engine Lock
  await M.Donor.updateOne({ _id: d.id }, { $set: { activeDonationRequestId: null, commitmentCardId: a.card.id } });
  const legacyClaim = await M.Donor.findOneAndUpdate(
    { _id: d.id, activeDonationRequestId: null, commitmentCardId: null },
    { $set: { activeDonationRequestId: oid() } },
    { new: true },
  ).lean();
  assert.equal(legacyClaim, null);
  const src = require("fs").readFileSync(require.resolve("../services/donationLifecycle/service.js"), "utf8");
  assert.match(src, /\{ _id: donorId, activeDonationRequestId: null, commitmentCardId: null \}/);
});

test("Mark as Complete races Cancel Arrangement: one final status; Lock and Unit end consistent", async (t) => {
  if (skip(t)) return;
  const s = await seeker();
  const d = await donor();
  const a = await create(s, d.id);
  await act(d.userId, a.card.id, "accept");
  await act(d.userId, a.card.id, "choose");
  await act(s, a.card.id, "confirm_arrangement");
  const started = await act(d.userId, a.card.id, "donation_started");
  assert.ok(started.ok, started.code);
  const v = started.card.version;
  const results = await Promise.all([act(s, a.card.id, "mark_complete", v), act(d.userId, a.card.id, "cant_proceed", v)]);
  const oks = results.filter((r) => r.ok);
  assert.ok(oks.length <= 1);
  const c = (await card(a.card.id)).lc;
  const dn = await M.Donor.findById(d.id).lean();
  const unit = await M.RequestUnit.findById(a.card.unitId).lean();
  if (c.final.status === "completed_seeker_confirmed") {
    assert.equal(unit.state, "filled");
    assert.ok(dn.nextAvailableDate);
  } else {
    // Can't Proceed after Donation Started is a failure report, not an ending: the
    // commitment runs on until the seeker answers (Q-FAIL-1)
    assert.equal(c.final.status, null);
    assert.equal(c.stage, "donation_started");
    assert.equal(!!(c.failure && c.failure.reportedAt), results[1].ok);
    assert.equal(String(dn.commitmentCardId), String(a.card.id));
  }
  if (c.final.status) {
    assert.equal(dn.commitmentCardId, null, "the Lock never outlives the commitment");
    assert.equal((await card(a.card.id)).v2OpenPair, undefined, "the pair is free again once final");
  }
});

test("Seekability sort (real aggregation): fewest open requests first, hidden (resting) last", async (t) => {
  if (skip(t)) return;
  const { seekabilityStages } = require("../utils/nearbyDonors");
  const busy = await donor();
  const free = await donor();
  const resting = await donor();
  await M.Donor.updateOne({ _id: resting.id }, { nextAvailableDate: new Date(Date.now() + 30 * 86400000) });
  assert.ok((await create(await seeker(), busy.id)).ok);
  assert.ok((await create(await seeker(), busy.id)).ok);
  const ids = [busy.id, free.id, resting.id].map((x) => new (require("mongoose").Types.ObjectId)(x));
  const rows = await M.Donor.aggregate([{ $match: { _id: { $in: ids } } }, ...seekabilityStages()]);
  assert.deepEqual(rows.map((r) => [String(r._id), r._seek]), [[free.id, 100], [busy.id, 80], [resting.id, -1]]);
});
