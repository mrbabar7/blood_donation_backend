// Login renewal against a real MongoDB and the real /auth/refresh route: a reply lost on
// the way to the phone must not sign the person out, and real reuse must still be caught.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

let mongod;
let server;
let mongoose;
let Session;
let User;
let svc;
let base = "";
let skipReason = null;

test.before(async () => {
  try {
    const { MongoMemoryServer } = require("mongodb-memory-server-core");
    mongod = await MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${err.message}`.slice(0, 200);
    return;
  }
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "renewal" });
  Session = require("../models/sessionModel");
  User = require("../models/userMode");
  svc = require("../utils/sessionService");
  const { protect } = require("../middlewares/authMiddleware");
  const app = express();
  app.use(express.json());
  app.set("trust proxy", true); // each test call uses its own address, so the rate limit stays out of the way
  app.use("/auth", require("../routes/authRouter"));
  app.get("/me", protect, (req, res) => res.json({ id: String(req.user._id) }));
  server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (server) await new Promise((ok) => server.close(ok));
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

let n = 0;
const login = async () => {
  n += 1;
  const user = await User.create({ name: `U${n}`, email: `u${n}@example.com`, password: "x", isVerified: true });
  return { user, ...(await svc.startSession(user, { headers: {}, ip: "1.1.1.1" })) };
};
const refresh = async (refreshToken) => {
  n += 1;
  const r = await fetch(`${base}/auth/refresh`, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.0.${n >> 8}.${n & 255}` }, body: JSON.stringify({ refreshToken }) });
  return { status: r.status, body: await r.json() };
};
const me = async (token) => (await fetch(`${base}/me`, { headers: { Authorization: `Bearer ${token}` } })).status;
const pass = (user, days) => Session.updateOne({ userId: user._id }, { $set: { previousRotatedAt: new Date(Date.now() - days * 86400000) } });

test("a renewal reply lost two days ago does not sign the person out", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const s = await login();
  assert.equal((await refresh(s.refreshToken)).status, 200); // lost
  await pass(s.user, 2);
  const again = await refresh(s.refreshToken);
  assert.equal(again.status, 200);
  assert.equal(await me(again.body.token), 200);
  const row = await Session.findOne({ userId: s.user._id }).lean();
  assert.equal(row.rotationConfirmed, true);
  assert.deepEqual(row.outstandingRefreshTokenHashes, []);
  assert.equal(row.revokedAt, null);
});

test("an old token replayed after the new one is in use ends the session", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const s = await login();
  const next = await refresh(s.refreshToken);
  assert.equal(await me(next.body.token), 200);
  await pass(s.user, 1);
  const replay = await refresh(s.refreshToken);
  assert.deepEqual([replay.status, replay.body.code], [401, "SESSION_REVOKED"]);
  assert.equal(await me(next.body.token), 401);
});

test("a session saved before this change renews as before", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const s = await login();
  await Session.collection.updateOne({ userId: s.user._id }, { $unset: { rotationConfirmed: "", outstandingRefreshTokenHashes: "" } });
  const next = await refresh(s.refreshToken);
  assert.equal(next.status, 200);
  assert.equal(await me(next.body.token), 200);
});

test("ten renewals at the same moment leave a working login", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const s = await login();
  const all = await Promise.all(Array.from({ length: 10 }, () => refresh(s.refreshToken)));
  assert.ok(all.some((r) => r.status === 200));
  assert.ok(all.every((r) => r.status === 200 || r.status === 409), JSON.stringify(all.map((r) => r.status)));
  await pass(s.user, 1);
  assert.equal((await refresh(s.refreshToken)).status, 200);
});
