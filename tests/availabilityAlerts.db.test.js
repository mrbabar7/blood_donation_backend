// Donor availability alert, "Notify me when available" (D-61, FD §15.1; SC-A7), on a
// real MongoDB: when it is offered, when it fires and when it must not, once only,
// cancel, set again, and older rows. Skipped with the reason when the MongoDB binary
// is not there, never reported as passed.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { createAvailabilityAlerts, alertStateOf, PUSH_TEXT } = require("../services/availabilityAlerts");

let mongod = null;
let mongoose = null;
let skipReason = null;
let M = {};
let pushes = [];
let alerts = null;
const DAY = 86400000;
const oid = () => new (require("mongoose").Types.ObjectId)();
const skip = (t) => {
  if (skipReason) t.skip(skipReason);
  return !!skipReason;
};

test.before(async () => {
  try {
    const { MongoMemoryServer } = require("mongodb-memory-server-core");
    mongod = await MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${(err && err.message) || err}`.slice(0, 200);
    return;
  }
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "alerts" });
  const form = require("../models/formModel");
  M = { Donor: form.Donor, DonationRequest: form.DonationRequest, Alert: require("../models/availabilitySubscriptionModel"), Notification: require("../models/notificationModel") };
  for (const m of Object.values(M)) await m.syncIndexes();
  const requestability = require("../services/requestLifecycle/requestability");
  const repo = require("../services/requestLifecycle/repo").createMongoRepo();
  alerts = createAvailabilityAlerts({
    store: require("../services/availabilityAlerts").mongoStore(),
    check: (a) => requestability.check(repo, a),
    inApp: require("../services/requestLifecycle/inApp"),
    push: { emitInApp: () => {}, pushTo: async (userId, n) => { pushes.push({ userId: String(userId), ...n }); if (n.fail) throw new Error("x"); return true; } },
    log: { error: () => {} },
  });
});
test.after(async () => {
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});
test.beforeEach(() => {
  pushes = [];
});

const { subscribeToAvailability, unsubscribeFromAvailability } = require("../controllers/seekerController/donorAvailabilitySubscription");
const call = async (fn, seekerId, donorId) => {
  const res = { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await fn({ user: { id: String(seekerId) }, params: { donorId: String(donorId) } }, res);
  return res;
};
const donor = (extra = {}) =>
  M.Donor.create({ userId: oid(), fullName: "Bilal Ahmed", age: 30, gender: "male", bloodType: "O+", mobileNumber: "0311", province: "Punjab", district: "Lahore", isAvailable: true, ...extra });
const resting = (extra = {}) => donor({ isAvailable: false, nextAvailableDate: new Date(Date.now() + 5 * DAY), availabilityReconciled: false, ...extra });
const endRest = (d) => M.Donor.updateOne({ _id: d._id }, { nextAvailableDate: new Date(Date.now() - 1000), availabilityReconciled: true, isAvailable: true });
const inbox = (userId) => M.Notification.find({ userId }).lean();
const row = (seekerId, donorId) => M.Alert.findOne({ seekerId, donorId }).lean();

test("offered for a donor who can't take requests; never for one who can; a second tap adds nothing", async (t) => {
  if (skip(t)) return;
  const s = oid();
  const d = await resting();
  assert.equal((await call(subscribeToAvailability, s, d._id)).code, 201);
  const again = await call(subscribeToAvailability, s, d._id);
  assert.equal(again.body.alreadySubscribed, true);
  assert.equal(await M.Alert.countDocuments({ seekerId: s }), 1);
  assert.equal((await call(subscribeToAvailability, s, (await donor())._id)).body.code, "ALREADY_AVAILABLE");
  // Another existing restriction: offered too, and the answer does not say why
  const other = await donor();
  await M.Donor.updateOne({ _id: other._id }, { requestRestrictedUntil: new Date(Date.now() + DAY) }); // server-managed
  const restricted = await call(subscribeToAvailability, s, other._id);
  assert.equal(restricted.code, 201);
  assert.deepEqual(Object.keys(restricted.body).sort(), ["alreadySubscribed", "subscribed", "success"]);
});

test("the rest ends and the donor is requestable: one In-App with the name, one generic Push, then used up", async (t) => {
  if (skip(t)) return;
  const s = oid();
  const d = await resting();
  await call(subscribeToAvailability, s, d._id);
  assert.equal(await alerts.run(), 0, "still resting");
  await endRest(d);
  assert.equal(await alerts.run(d._id), 1);
  const notes = await inbox(s);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].title, "Donor Available");
  assert.match(notes[0].message, /^Bilal Ahmed is now available to receive new blood requests in the app\./);
  assert.equal(notes[0].link, `/donor-profile/${d._id}`);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].message, PUSH_TEXT);
  assert.ok(!JSON.stringify(pushes[0]).includes("Bilal"), "Push never names the donor");
  assert.equal((await inbox(d.userId)).length, 0, "the donor is never told who follows them");
  assert.equal(alertStateOf(await row(s, d._id)).state, "delivered");
  await Promise.all([alerts.run(), alerts.run(d._id)]);
  assert.equal((await inbox(s)).length, 1);
  assert.equal(pushes.length, 1);
});

test("the rest ends with Availability off: nothing is sent, the donor's choice is kept, and it fires when switched on", async (t) => {
  if (skip(t)) return;
  const { reconcileDonorAvailability } = require("../services/donorAvailabilityService");
  const s = oid();
  const d = await resting({ availabilitySwitch: false });
  await call(subscribeToAvailability, s, d._id);
  await M.Donor.updateOne({ _id: d._id }, { nextAvailableDate: new Date(Date.now() - 1000) });
  await reconcileDonorAvailability(await M.Donor.findById(d._id));
  const after = await M.Donor.findById(d._id).lean();
  assert.equal(after.isAvailable, false, "the end of a rest never switches a donor on");
  assert.equal(await alerts.run(d._id), 0);
  assert.equal(alertStateOf(await row(s, d._id)).state, "on");
  await M.Donor.updateOne({ _id: d._id }, { availabilitySwitch: true, isAvailable: true });
  // The recheck started by the end of the rest may still be running and send it first
  await alerts.run(d._id);
  assert.equal(alertStateOf(await row(s, d._id)).state, "delivered");
});

test("committed, restricted or suspended: the alert stays on until that ends", async (t) => {
  if (skip(t)) return;
  for (const block of [{ commitmentCardId: oid() }, { requestRestrictedUntil: new Date(Date.now() + DAY) }, { isSuspended: true }]) {
    const key = Object.keys(block)[0];
    const s = oid();
    const d = await resting();
    await call(subscribeToAvailability, s, d._id);
    await endRest(d);
    await M.Donor.updateOne({ _id: d._id }, block);
    assert.equal(await alerts.run(d._id), 0, key);
    assert.equal(alertStateOf(await row(s, d._id)).state, "on", key);
    await M.Donor.updateOne({ _id: d._id }, { [key]: key === "isSuspended" ? false : null });
    assert.equal(await alerts.run(d._id), 1, `${key} ended`);
  }
});

test("a seeker who already has an open request with the donor is not told; the others are", async (t) => {
  if (skip(t)) return;
  const [busy, free] = [oid(), oid()];
  const d = await resting();
  await call(subscribeToAvailability, busy, d._id);
  await call(subscribeToAvailability, free, d._id);
  await endRest(d);
  await M.DonationRequest.create({ engine: "v2", lc: { method: "simple", parentRequestId: oid(), unitId: oid() }, seekerId: busy, donorId: d._id, requestedBloodType: "O+", seekerName: "S", seekerPhone: "1", seekerLocation: { province: "P", city: "L", addressLine: "x" } });
  assert.equal(await alerts.run(d._id), 1);
  assert.equal((await inbox(busy)).length, 0);
  assert.equal((await inbox(free)).length, 1);
});

test("cancel keeps the date and sends nothing; the same pair can set a new alert, which fires once more", async (t) => {
  if (skip(t)) return;
  const s = oid();
  const d = await resting();
  await call(subscribeToAvailability, s, d._id);
  const c = await call(unsubscribeFromAvailability, s, d._id);
  assert.equal(c.body.subscribed, false);
  assert.equal(alertStateOf(await row(s, d._id)).state, "cancelled");
  await endRest(d);
  assert.equal(await alerts.run(d._id), 0);
  await M.Donor.updateOne({ _id: d._id }, { isAvailable: false, nextAvailableDate: new Date(Date.now() + DAY) });
  assert.equal((await call(subscribeToAvailability, s, d._id)).body.subscribed, true);
  assert.equal(alertStateOf(await row(s, d._id)).state, "on");
  await endRest(d);
  assert.equal(await alerts.run(d._id), 1);
  assert.equal(await M.Alert.countDocuments({ seekerId: s, donorId: d._id }), 1);
});

test("Push fails: the In-App record stays and is not repeated; a retry after a crash adds nothing", async (t) => {
  if (skip(t)) return;
  const s = oid();
  const d = await resting();
  await call(subscribeToAvailability, s, d._id);
  await endRest(d);
  const requestability = require("../services/requestLifecycle/requestability");
  const repo = require("../services/requestLifecycle/repo").createMongoRepo();
  const store = require("../services/availabilityAlerts").mongoStore();
  let crash = true;
  const flaky = createAvailabilityAlerts({
    store: { ...store, markDelivered: async (...a) => { if (crash) throw new Error("crash after the record"); return store.markDelivered(...a); } },
    check: (a) => requestability.check(repo, a),
    inApp: require("../services/requestLifecycle/inApp"),
    push: { emitInApp: () => {}, pushTo: async () => { throw new Error("push down"); } },
    log: { error: () => {} },
  });
  await flaky.run(d._id);
  assert.equal((await inbox(s)).length, 1);
  assert.equal((await row(s, d._id)).notifiedAt, null);
  crash = false;
  await flaky.run(d._id);
  assert.equal((await inbox(s)).length, 1);
  assert.equal(alertStateOf(await row(s, d._id)).state, "delivered");
});

test("rows written before this change: waiting ones still wait, delivered ones are not sent again", async (t) => {
  if (skip(t)) return;
  const [waiting, done] = [oid(), oid()];
  const d = await donor();
  await M.Alert.collection.insertMany([
    { seekerId: waiting, donorId: d._id, subscribedAt: new Date(), notifiedAt: null },
    { seekerId: done, donorId: d._id, subscribedAt: new Date(), notifiedAt: new Date() },
  ]);
  assert.equal(await alerts.run(d._id), 1);
  assert.equal((await inbox(waiting)).length, 1);
  assert.equal((await inbox(done)).length, 0);
});
