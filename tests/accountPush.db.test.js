// The main push switch works for every account, donor or not, and signing out stops
// notifications to that phone. Real MongoDB, real routes, real models.
// Run: npm run test:push
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

let mongod;
let mongoose;
let server;
let User;
let Donor;
let sessions;
let push;
let base = "";
let skipReason = null;
const sent = [];

test.before(async () => {
  try {
    const { MongoMemoryServer } = require("mongodb-memory-server-core");
    mongod = await MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${err.message}`.slice(0, 200);
    return;
  }
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "accountPush" });
  User = require("../models/userMode");
  ({ Donor } = require("../models/formModel"));
  sessions = require("../utils/sessionService");
  push = require("../services/requestLifecycle/push").createPush({ sendPushNotification: async (token) => sent.push(token), emitToUser: () => {} });
  const app = express();
  app.use(express.json());
  app.set("trust proxy", true);
  app.use("/auth", require("../routes/authRouter"));
  app.use("/user", require("../routes/userRouter"));
  server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (server) await new Promise((ok) => server.close(ok));
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

let n = 0;
const account = async (over = {}) => {
  n += 1;
  const user = await User.create({ name: `U${n}`, email: `push${n}@example.com`, password: "x", isVerified: true, fcmToken: `phone-${n}`, ...over });
  return { user, ...(await sessions.startSession(user, { headers: {}, ip: "1.1.1.1" })) };
};
const donorOf = (user, over = {}) =>
  Donor.create({ userId: user._id, fullName: user.name, age: 30, gender: "Male", bloodType: "O+", mobileNumber: "+92 3001234567", province: "Punjab", district: "Lahore", ...over });
const call = async (who, method, path, body) => {
  const r = await fetch(base + path, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${who.token}` }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const setPush = (who, on) => call(who, "PUT", "/user/preferences", { notificationPrefs: { pushEnabled: on } });
const isOn = async (who) => (await call(who, "GET", "/user/preferences")).body.notificationPrefs.pushEnabled;
const reaches = async (who) => {
  sent.length = 0;
  await push.pushTo(who.user._id, { title: "t", message: "m", category: "status", data: {} });
  return sent.length === 1;
};

test("an account that never registered as a donor can turn push off and on", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const who = await account();
  assert.equal(await isOn(who), true);
  assert.equal(await reaches(who), true);
  const off = await setPush(who, false);
  assert.equal(off.status, 200);
  assert.equal(off.body.notificationPrefs.pushEnabled, false);
  assert.equal(await isOn(who), false);
  assert.equal(await reaches(who), false);
  await setPush(who, true);
  assert.equal(await reaches(who), true);
});

test("a donor's switch is the one Admin sees, and Admin's change shows in the app", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const who = await account();
  await donorOf(who.user);
  await setPush(who, false);
  assert.equal((await Donor.findOne({ userId: who.user._id })).pushNotificationsEnabled, false);
  assert.equal(await reaches(who), false);
  // What Admin's donor controls and older app versions write
  await Donor.updateOne({ userId: who.user._id }, { $set: { pushNotificationsEnabled: true } });
  assert.equal(await isOn(who), true);
  assert.equal(await reaches(who), true);
});

test("a donor who had push off before this change still has it off", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const who = await account();
  await User.collection.updateOne({ _id: who.user._id }, { $unset: { "notificationPrefs.pushEnabled": "" } });
  await donorOf(who.user, { pushNotificationsEnabled: false });
  assert.equal(await isOn(who), false);
  assert.equal(await reaches(who), false);
});

test("the other notification switches don't touch the main one", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const who = await account();
  await setPush(who, false);
  const r = await call(who, "PUT", "/user/preferences", { notificationPrefs: { chatMessages: false } });
  assert.equal(r.body.notificationPrefs.pushEnabled, false);
  assert.equal(r.body.notificationPrefs.chatMessages, false);
  assert.equal(r.body.notificationPrefs.statusChanges, true);
});

test("the switch moves with the person when a donor profile is made or deleted", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { registerAsDonor } = require("../controllers/donorController/registerAsDonor");
  const { deleteProfile } = require("../controllers/donorController/deleteProfile");
  const run = (handler, req) => new Promise((ok) => { const res = { status: (c) => { res.code = c; return res; }, json: (body) => ok({ code: res.code || 200, body }) }; handler({ headers: {}, body: {}, ...req }, res); });
  const who = await account();
  await setPush(who, false);
  const made = await run(registerAsDonor, { user: who.user, body: { fullName: "U", age: 30, gender: "Male", bloodType: "O+", mobileNumber: "+92 3001234567", province: "Punjab", district: "Lahore" } });
  assert.equal(made.code, 201, JSON.stringify(made.body));
  assert.equal(made.body.donor.pushNotificationsEnabled, false);
  await setPush(who, true);
  await Donor.updateOne({ userId: who.user._id }, { $set: { pushNotificationsEnabled: false } });
  const gone = await run(deleteProfile, { user: who.user });
  assert.equal(gone.code, 200, JSON.stringify(gone.body));
  assert.equal(await isOn(who), false);
});

test("signing out stops notifications to that phone only", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const who = await account({ expoPushToken: "ExponentPushToken[a]", voipPushToken: "voip-a" });
  const other = await account();
  const phone = who.user.fcmToken;
  // Another phone registered later: the first one's sign-out must not silence it
  assert.equal((await call(who, "POST", "/auth/logout", { pushToken: "older-phone" })).status, 200);
  assert.equal((await User.findById(who.user._id)).fcmToken, phone);
  // Somebody else's token is never touched
  await call(who, "POST", "/auth/logout", { pushToken: other.user.fcmToken });
  assert.equal((await User.findById(other.user._id)).fcmToken, other.user.fcmToken);
  await call(who, "POST", "/auth/logout", { pushToken: phone, expoPushToken: "ExponentPushToken[a]", voipToken: "voip-a" });
  const after = await User.findById(who.user._id);
  assert.deepEqual([after.fcmToken, after.expoPushToken, after.voipPushToken], [null, null, null]);
  assert.equal(await reaches(who), false);
});

test("signing out without push tokens works as before, and odd values are ignored", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const who = await account();
  const r = await call(who, "POST", "/auth/logout", { pushToken: { $ne: null } });
  assert.equal(r.status, 200);
  assert.equal((await User.findById(who.user._id)).fcmToken, who.user.fcmToken);
  assert.equal((await call(who, "GET", "/user/preferences")).status, 401);
});
