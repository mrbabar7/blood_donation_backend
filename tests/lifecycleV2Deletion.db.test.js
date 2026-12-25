// Deleting a donor profile or an account must not leave a request without its donor
// (RL-51, Q-LOCK-6), on a real MongoDB through the real controllers. Also: a rest that
// ends is announced once (Q-NOT-21). Skipped with the reason without the MongoDB binary.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

let mongod = null;
let mongoose = null;
let skipReason = null;
let M = {};
let svc = null;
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
  await mongoose.connect(mongod.getUri(), { dbName: "lc2delete" });
  const form = require("../models/formModel");
  M = {
    Donor: form.Donor,
    DonationRequest: form.DonationRequest,
    User: require("../models/userMode"),
    Address: require("../models/addressModel"),
    Notification: require("../models/notificationModel"),
    DataRequest: require("../models/dataRequestModel"),
  };
  await M.Notification.syncIndexes();
  svc = require("../services/requestLifecycle/service").createRequestLifecycleService({
    repo: require("../services/requestLifecycle/repo").createMongoRepo(),
    inApp: require("../services/requestLifecycle/inApp"),
    push: { pushTo: async () => true, emitInApp: () => {} },
  });
  require("../controllers/requestLifecycleController").__setService(svc);
});
test.after(async () => {
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

let n = 0;
async function person(name) {
  n += 1;
  const u = await M.User.create({ name, email: `p${n}@test.local`, phone: `0300${1000000 + n}`, isVerified: true });
  await M.Address.create({ user: u._id, isPrimary: true, fullName: name, phone: "03001111111", province: "Punjab", city: "Lahore", addressLine: "1 Road" });
  return String(u._id);
}
async function donor(name) {
  const userId = await person(name);
  const d = await M.Donor.create({ userId, fullName: name, age: 30, gender: "male", bloodType: "O+", mobileNumber: "03112222222", province: "Punjab", district: "Lahore", isAvailable: true });
  return { id: String(d._id), userId };
}
async function sent(seekerUserId, donorId) {
  const r = await svc.createSimpleRequest({ seekerUserId, body: { donorId, bloodGroup: "O+", validity: { hours: 72 } } });
  assert.ok(r.ok, r.code);
  return r.card.id;
}
const act = async (userId, cardId, action) => assert.ok((await svc.act({ userId, cardId, action, body: {} })).ok, action);
const statusOf = async (id) => (await M.DonationRequest.findById(id).lean()).lc.final.status;
async function call(fn, req) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await fn({ headers: {}, ...req }, res);
  return res;
}

test("deleting a donor profile: refused while committed; otherwise its open cards end, and the person's own requests stay", async (t) => {
  if (skip(t)) return;
  const { deleteProfile } = require("../controllers/donorController/deleteProfile");
  const [seeker, d, other] = [await person("Ayesha"), await donor("Bilal"), await donor("Hamza")];
  const card = await sent(seeker, d.id);
  const own = await sent(d.userId, other.id); // the donor is also a seeker
  await act(d.userId, card, "accept");
  await act(d.userId, card, "choose");
  const refused = await call(deleteProfile, { user: { id: d.userId } });
  assert.deepEqual([refused.code, refused.body.code, refused.body.cardId], [409, "ACCOUNT_COMMITTED", card]);
  assert.ok(await M.Donor.exists({ _id: d.id }));

  await act(d.userId, card, "cancel_selection");
  assert.equal((await call(deleteProfile, { user: { id: d.userId } })).code, 200);
  assert.equal(await M.Donor.exists({ _id: d.id }), null);
  assert.equal(await statusOf(card), "account_closed");
  assert.equal(await statusOf(own), null, "their own request is not touched");
  const notes = await M.Notification.find({ userId: seeker }).lean();
  assert.ok(notes.some((x) => x.data.event === "account_closed"));
  assert.ok(notes.every((x) => !x.data.party), "the seeker's list no longer names the donor");
  assert.ok((await M.Notification.find({ userId: other.userId }).lean()).every((x) => x.data.party === "Bilal"), "their name as a seeker stays");
});

test("an Admin fulfilling a deletion request follows the same rule", async (t) => {
  if (skip(t)) return;
  const { fulfillDataRequest } = require("../controllers/admin/privacyController");
  const [seeker, d] = [await person("Sana"), await donor("Usman")];
  const card = await sent(seeker, d.id);
  await act(d.userId, card, "accept");
  await act(d.userId, card, "choose");
  const request = await M.DataRequest.create({ userId: d.userId, requesterName: "Usman", type: "deletion" });
  const admin = { _id: oid(), name: "Admin" };
  const run = () => call(fulfillDataRequest, { params: { id: String(request._id) }, admin });
  assert.equal((await run()).code, 409);
  assert.ok(await M.User.exists({ _id: d.userId }));
  await act(d.userId, card, "cancel_selection");
  assert.equal((await run()).code, 200);
  assert.equal(await M.User.exists({ _id: d.userId }), null);
  assert.equal(await statusOf(card), "account_closed");
});

test("the end of a rest is announced once: by the request it came from, or else by the availability job", async (t) => {
  if (skip(t)) return;
  const { reconcileDonorAvailability } = require("../services/donorAvailabilityService");
  const ended = new Date(Date.now() - 3600000);
  const [withCard, without] = [await donor("Ali"), await donor("Omar")];
  const card = await sent(await person("Hina"), withCard.id);
  await M.DonationRequest.updateOne({ _id: card }, { $set: { "lc.eligibleAgainAt": ended } });
  for (const d of [withCard, without]) {
    await M.Donor.updateOne({ _id: d.id }, { $set: { nextAvailableDate: ended, isAvailable: false, availabilityReconciled: false } });
    assert.equal(await reconcileDonorAvailability(await M.Donor.findById(d.id)), true);
  }
  await new Promise((r) => setTimeout(r, 200));
  const told = (d) => M.Notification.countDocuments({ userId: d.userId, message: /recovery period/ });
  assert.equal(await told(withCard), 0);
  assert.equal(await told(without), 1);
});
