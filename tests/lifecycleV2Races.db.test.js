// Real-MongoDB race and concurrency tests of the new Request Lifecycle (Phase 1):
// the Commitment Lock, the Unit claim, compare-and-set on the card version, the
// one-open-card-per-pair index, idempotent notifications and history. Uses mongodb-memory-server (a real mongod).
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
    SendLimit: require("../models/sendLimitModel"),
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

test("one card per Streak Unit: two donors asked for one Unit at the same instant; exactly one card (OC-1)", async (t) => {
  if (skip(t)) return;
  const s = await seeker();
  const ds = await Promise.all([donor(), donor(), donor(), donor()]);
  const r = await svc.createSimpleRequest({ seekerUserId: s, body: { method: "streak", bloodGroup: "O+", units: 2, donorIds: [ds[0].id] } });
  assert.ok(r.ok, r.code);
  const open = r.campaign.units.find((u) => u.state === "open");
  const sends = await Promise.all(ds.slice(1).map((d) => svc.findAnotherDonor({ seekerUserId: s, requestId: r.request.id, unitId: open.id, body: { donorId: d.id } })));
  assert.equal(sends.filter((x) => x.ok).length, 1, JSON.stringify(sends.map((x) => x.code)));
  assert.ok(sends.filter((x) => !x.ok).every((x) => x.code === "UNIT_HAS_CARD"));
  assert.equal(await M.DonationRequest.countDocuments({ "lc.unitId": open.id }), 1);
  // The Unit is free again once its card has ended
  await act(s, sends.find((x) => x.ok).card.id, "cancel_request");
  const free = ds.slice(1).find((_, i) => !sends[i].ok);
  assert.ok((await svc.findAnotherDonor({ seekerUserId: s, requestId: r.request.id, unitId: open.id, body: { donorId: free.id } })).ok);
});

test("repair reads locked donors and held cards from the real database", async (t) => {
  if (skip(t)) return;
  const [s, d] = [await seeker(), await donor()];
  const c = (await create(s, d.id)).card;
  await M.Donor.updateOne({ _id: d.id }, { commitmentCardId: oid() }); // its card is gone
  await M.DonationRequest.updateOne({ _id: c.id }, { "lc.holdReasons": ["donor_busy"], "lc.heldAt": new Date(now - 3600 * 1000) });
  await svc.repairInterrupted();
  assert.equal((await M.Donor.findById(d.id).lean()).commitmentCardId, null);
  assert.deepEqual((await card(c.id)).lc.holdReasons, []);
});

test("deleting the donor profile and registering again keeps the 90 days, a restriction and server-owned fields", async (t) => {
  if (skip(t)) return;
  const User = require("../models/userMode");
  const Restriction = require("../models/userRestrictionModel");
  const { registerAsDonor } = require("../controllers/donorController/registerAsDonor");
  const { deleteProfile } = require("../controllers/donorController/deleteProfile");
  const { updateDonorProfile } = require("../controllers/donorController/updateDonorProfile");
  const user = await User.create({ name: "D", email: `d${Date.now()}@test.local` });
  const d = await donor();
  const until = new Date(Date.now() + 40 * 24 * 3600 * 1000);
  await M.Donor.updateOne({ _id: d.id }, { userId: user._id, nextAvailableDate: until, isAvailable: false, isSuspended: true });
  const res = () => { const o = {}; o.status = (n) => ((o.code = n), o); o.json = (b) => ((o.body = b), o); return o; };
  const call = async (fn, body = {}) => { const o = res(); await fn({ user, body, headers: {} }, o); return o; };
  await call(updateDonorProfile, { fullName: "New name", isSuspended: false, livesSaved: 99, rating: 5 });
  let row = await M.Donor.findOne({ userId: user._id }).lean();
  assert.deepEqual([row.fullName, row.isSuspended, row.livesSaved, row.rating], ["New name", true, 0, 0]);

  await Restriction.create({ userId: user._id, role: "donor", donorId: d.id, caseId: oid(), from: new Date(), until, createdBy: oid() });
  assert.equal((await call(deleteProfile)).body.success, true);
  const r = await call(registerAsDonor, { fullName: "D", age: 30, gender: "male", bloodType: "O+", mobileNumber: "03110000000", province: "Punjab", district: "Lahore", nextAvailableDate: null });
  assert.equal(r.code, 201);
  row = await M.Donor.findOne({ userId: user._id }).lean();
  assert.equal(+row.nextAvailableDate, +until);
  assert.equal(row.isAvailable, false);
  assert.equal(+row.requestRestrictedUntil, +until);
  assert.equal(String((await Restriction.findOne({ userId: user._id }).lean()).donorId), String(row._id));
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

// ------------------------------------------------------------------ 100 donors per hour
const { createMongoRepo: limitRepo } = require("../services/requestLifecycle/repo");
const { createSendLimit } = require("../services/requestLifecycle/sendLimit");
const limiter = () => createSendLimit({ repo: limitRepo(), clock: () => new Date(now) }); // one per "server"

test("send limit: parallel sends from several servers never pass 100 together", async (t) => {
  if (skip(t)) return;
  const user = String(oid());
  const servers = [limiter(), limiter(), limiter()];
  // 8 sends of 20 donors at the same instant, the very first ones of this user included
  const r = await Promise.all(Array.from({ length: 8 }, (_, i) => servers[i % 3].reserve(user, 20)));
  assert.equal(r.filter((x) => x.ok).length, 5);
  assert.equal((await servers[0].status(user)).used, 100);
  assert.equal(await M.SendLimit.countDocuments({ userId: user }), 1);
  // Two of the five campaigns could not be sent: their places come back
  const won = r.filter((x) => x.ok);
  await won[0].done();
  await won[1].done();
  assert.equal((await servers[1].status(user)).remaining, 40);
  // An hour later every place is free, exactly on time
  now += 3600 * 1000 - 1;
  assert.equal((await servers[2].status(user)).used, 60);
  now += 1;
  assert.equal((await servers[2].status(user)).used, 0);
  assert.equal((await servers[2].reserve(user, 100)).ok, true);
});

test("send limit: the same tap from two devices sends once and counts once", async (t) => {
  if (skip(t)) return;
  const s = await seeker();
  const d = await donor();
  const r = await Promise.all([create(s, d.id), create(s, d.id), create(s, d.id)]);
  assert.equal(r.filter((x) => x.ok).length, 1);
  assert.equal((await svc.getSendLimit({ userId: s })).sendLimit.used, 1);
});

test("send limit: a refused user is told once when they can send again", async (t) => {
  if (skip(t)) return;
  const s = await seeker();
  const l = limiter();
  const full = await l.reserve(s, 100);
  for (let i = 0; i < 100; i += 1) full.sent();
  await full.done();
  const no = await create(s, (await donor()).id);
  assert.deepEqual([no.ok, no.status, no.code, no.sendLimit.remaining], [false, 429, "SEND_LIMIT_REACHED", 0]);
  assert.equal(await svc.notifySendLimitOpen(), 0);
  now += 3600 * 1000;
  const told = await Promise.all([svc.notifySendLimitOpen(), svc.notifySendLimitOpen()]);
  assert.equal(told[0] + told[1], 1);
  assert.equal(await M.Notification.countDocuments({ userId: s, "data.event": "send_limit_open" }), 1);
});
