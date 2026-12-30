// In-app calls from end to end: the real routes, sockets, sessions and models on a real
// MongoDB, with only the push network replaced. Each phone below is a signed-in session with
// its own push token, exactly as the app registers it.
// Run: npm run test:calls
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const { io } = require("socket.io-client");

Object.assign(process.env, {
  JWT_SECRET: process.env.JWT_SECRET || "test-secret",
  CALL_RING_WINDOW_MS: "4000", CALL_CONNECT_WINDOW_MS: "1500", CALL_RING_AGAIN_MS: "250",
  CALL_SWEEP_INTERVAL_MS: "100", CALL_LOST_MS: "600", CALL_CALLER_LOST_MS: "400", CALL_BOOT_GRACE_MS: "1",
  REDIS_URL: "",
});

let mongod, mongoose, server, base, M, push, state, sockets, sessions;
let skipReason = null;
const pushes = [];
const open = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) assert.fail(`not in time: ${what}`);
    await wait(15);
  }
}
const it = (name, fn) => test(name, async (t) => (skipReason ? t.skip(skipReason) : fn(t)));

test.before(async () => {
  try {
    mongod = await require("mongodb-memory-server-core").MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${err.message}`.slice(0, 200);
    return;
  }
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "calls" });
  const { DonationRequest, Donor } = require("../models/formModel");
  M = {
    Call: require("../models/callModel"), Support: require("../models/supportCallModel"), User: require("../models/userMode"),
    Session: require("../models/sessionModel"), Block: require("../models/blockModel"), DonationRequest, Donor,
  };
  await M.Call.syncIndexes();
  push = require("../services/callPushService");
  push.setSender(async (m) => { pushes.push(m); });
  state = require("../services/callStateService");
  sockets = require("../services/socketService");
  sessions = require("../utils/sessionService");
  const app = express();
  app.use(express.json());
  app.use("/calls", require("../routes/callRouter"));
  server = http.createServer(app);
  sockets.initSocket(server);
  require("../services/callLifecycleService").startCallExpirySweeper();
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.afterEach(async () => {
  open.splice(0).forEach((s) => s.close());
  if (skipReason) return;
  await Promise.all([M.Call.deleteMany({}), M.Support.deleteMany({})]);
  await wait(60);
  pushes.length = 0;
});
test.after(async () => {
  if (sockets) sockets.getIO().close();
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setTimeout(() => process.exit(), 200).unref();
});

let n = 0;
async function user(name, over = {}) {
  n += 1;
  return M.User.create({ name, email: `c${n}@example.test`, phone: `0300${2000000 + n}`, isVerified: true, ...over });
}
/** One phone of a person. `online: false` is a phone whose app is closed: it has only its push token and key. */
async function phone(u, { online = true, platform = "android" } = {}) {
  n += 1;
  const s = await sessions.startSession(u, { headers: {} });
  const p = { user: u, token: `phone-token-${n}`, sid: require("jsonwebtoken").decode(s.token).sid, access: s.token };
  p.rest = async (method, path, body, headers = { authorization: `Bearer ${s.token}` }) => {
    const r = await fetch(`${base}/calls${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  p.key = (await p.rest("POST", "/device", { fcmToken: p.token, platform })).key;
  // What the notification does while the app is closed
  p.native = (method, path, body) => p.rest(method, path, body, { "x-call-key": p.key });
  p.pushes = (type) => pushes.filter((m) => m.token === p.token && (!type || m.data.type === type));
  p.connect = async () => {
    const c = io(base, { transports: ["websocket"], reconnection: false, forceNew: true, auth: { token: s.token } });
    open.push(c);
    c.got = [];
    c.onAny((event, payload) => c.got.push({ event, payload }));
    c.of = (event) => c.got.filter((g) => g.event === event).map((g) => g.payload);
    c.ask = (event, payload) => c.timeout(3000).emitWithAck(event, payload);
    await new Promise((ok, no) => { c.once("connect", ok); c.once("connect_error", no); });
    p.socket = c;
    return c;
  };
  if (online) await p.connect();
  p.last = () => p.socket.of("call:state").map((x) => x.call).at(-1);
  p.sees = (status) => until(() => p.socket.of("call:state").find((x) => x.call.status === status), `${u.name} sees ${status}`);
  return p;
}
async function requestOf(seeker, donorUser, final = null) {
  const donorId = new mongoose.Types.ObjectId();
  await M.Donor.collection.insertOne({ _id: donorId, userId: donorUser._id });
  const _id = new mongoose.Types.ObjectId();
  await M.DonationRequest.collection.insertOne({
    _id, seekerId: seeker._id, donorId, engine: "v2", createdAt: new Date(),
    lc: { stage: "accepted", acceptedAt: new Date(), holdReasons: [], final: { status: final } },
  });
  return String(_id);
}
const press = () => `press-${++n}-${Date.now()}`;
const dial = (from, to, requestId, key = press()) => from.rest("POST", "", { requestId, toUserId: String(to._id || to.user._id), key });
/** Ali (seeker) and Sana (donor), who share a request. */
async function pair(opts = {}) {
  const [ali, sana] = [await user("Ali"), await user("Sana", opts.sana)];
  const requestId = await requestOf(ali, sana);
  return { ali: await phone(ali), sana: await phone(sana, opts.phone), requestId };
}
const stored = (id) => M.Call.findById(id).lean();

it("rings, answers, connects and ends, with the time counted from the connection", async () => {
  const { ali, sana, requestId } = await pair();
  const r = await dial(ali, sana, requestId);
  assert.equal(r.status, 201, JSON.stringify(r));
  assert.deepEqual([r.call.role, r.call.status, r.call.mine, r.call.peer.name], ["caller", "ringing", true, "Sana"]);
  const id = r.call.callId;
  const incoming = await until(() => sana.socket.of("call:incoming")[0], "incoming");
  assert.deepEqual([incoming.call.callId, incoming.call.peer.name, incoming.call.role], [id, "Ali", "callee"]);
  assert.ok(!JSON.stringify([incoming, r]).includes("0300"), "no phone number anywhere");

  // The phone says when it showed the call, and nonsense changes nothing
  await sana.rest("POST", `/${id}/ringing`, { after: "x", since: -5, via: "?" });
  await until(() => ali.last() && ali.last().ringingAt, "the caller sees that it rings");
  const a = await sana.rest("POST", `/${id}/accept`);
  assert.deepEqual([a.status, a.changed, a.call.mine], [200, true, true]);
  await ali.sees("accepted");

  assert.equal((await sana.socket.ask("call:join", { callId: id })).ok, true);
  assert.equal(ali.socket.of("call:ready").length, 0);
  assert.equal((await ali.socket.ask("call:join", { callId: id })).ok, true);
  await until(() => ali.socket.of("call:ready").length && sana.socket.of("call:ready").length, "both are ready");
  ali.socket.emit("call:signal", { callId: id, data: { type: "offer", sdp: "v=0" } });
  await until(() => sana.socket.of("call:signal")[0]?.data.sdp === "v=0", "offer");
  assert.equal(ali.socket.of("call:signal").length, 0, "nobody hears their own signal");

  await M.Call.updateOne({ _id: id }, { $set: { answeredAt: new Date(Date.now() - 30000), connectedAt: new Date(Date.now() - 12000) } });
  assert.equal((await ali.rest("POST", `/${id}/end`)).changed, true);
  await sana.sees("completed");
  const c = await stored(id);
  assert.deepEqual([c.status, c.durationSeconds, c.liveUsers], ["completed", 12, undefined]);
  // Over: signalling stops, and ending or answering it again changes nothing
  sana.socket.emit("call:signal", { callId: id, data: { type: "answer", sdp: "late" } });
  await wait(80);
  assert.equal(ali.socket.of("call:signal").length, 0);
  assert.equal((await sana.rest("POST", `/${id}/end`)).changed, false);
  assert.equal((await sana.rest("POST", `/${id}/accept`)).code, "CALL_OVER");
  for (const [who, direction] of [[ali, "outgoing"], [sana, "incoming"]]) {
    const row = (await who.rest("GET", "/history")).calls[0];
    assert.deepEqual([row.direction, row.outcome, row.durationSeconds], [direction, "answered", 12]);
  }
});

it("a closed app is rung by push and answers with its own key, never with the push alone", async () => {
  const { ali, sana, requestId } = await pair({ phone: { online: false } });
  const { call } = await dial(ali, sana, requestId);
  const m = await until(() => sana.pushes("INCOMING_CALL")[0], "push");
  assert.deepEqual(Object.keys(m.data).sort(), ["callId", "callerName", "expiresAt", "sentAt", "to", "ttlMs", "type"]);
  assert.deepEqual([m.data.callerName, m.data.to, m.android.priority, m.notification], ["Ali", sana.sid, "high", undefined]);
  assert.ok(m.android.ttl <= 4000 && m.android.ttl > 3000);
  await until(() => sana.pushes("INCOMING_CALL").length === 2, "rung again, nothing has confirmed it");

  // Knowing the push is worth nothing without the key of the signed-in phone
  for (const key of ["x", `${sana.sid}.${"a".repeat(64)}`, `${ali.sid}.${sana.key.split(".")[1]}`]) {
    assert.equal((await sana.rest("POST", `/${call.callId}/accept`, {}, { "x-call-key": key })).status, 401);
  }
  assert.equal((await ali.native("POST", `/${call.callId}/accept`)).status, 404, "the caller can't answer it");
  const stranger = await phone(await user("Stranger"));
  assert.equal((await stranger.native("POST", `/${call.callId}/accept`)).status, 404);
  assert.equal((await stranger.native("GET", `/${call.callId}/state`)).status, 404);
  assert.equal((await stranger.native("POST", `/${call.callId}/decline`)).status, 404);
  assert.equal((await stored(call.callId)).status, "ringing");
  // The key opens calls only
  assert.equal((await sana.native("POST", "", { requestId, toUserId: String(ali.user._id), key: press() })).status, 401);
  assert.equal((await sana.native("GET", "/history")).status, 401);

  const a = await sana.native("POST", `/${call.callId}/accept`);
  assert.deepEqual([a.status, a.call.mine, a.call.status], [200, true, "accepted"]);
  await ali.sees("accepted");
  // The app opens a moment later, on the same session
  await sana.connect();
  await ali.socket.ask("call:join", { callId: call.callId });
  assert.equal((await sana.socket.ask("call:join", { callId: call.callId })).ok, true);
  await until(() => ali.socket.of("call:ready").length, "ready");
});

it("Reject on the notification ends it for the caller at once, and no missed call is counted", async () => {
  const { ali, sana, requestId } = await pair({ phone: { online: false } });
  const { call } = await dial(ali, sana, requestId);
  assert.equal((await sana.native("POST", `/${call.callId}/decline`)).changed, true);
  await ali.sees("rejected");
  assert.equal((await sana.native("POST", `/${call.callId}/decline`)).changed, false, "pressing twice is harmless");
  assert.equal((await sana.rest("GET", "/missed")).digest.total, 0);
  assert.equal(sana.pushes("MISSED_CALLS").length, 0);
  assert.equal((await ali.rest("GET", "/history")).calls[0].outcome, "declined");
  assert.equal((await sana.rest("GET", "/history")).calls[0].outcome, "declined");
});

it("signing out, or a ban, ends the notification key with the session", async () => {
  const { ali, sana, requestId } = await pair({ phone: { online: false } });
  const { call } = await dial(ali, sana, requestId);
  await M.User.updateOne({ _id: sana.user._id }, { $set: { isBanned: true } });
  assert.equal((await sana.native("POST", `/${call.callId}/accept`)).status, 401);
  await M.User.updateOne({ _id: sana.user._id }, { $set: { isBanned: false } });
  await sessions.revokeSession(sana.sid);
  assert.equal((await sana.native("POST", `/${call.callId}/accept`)).status, 401);
  pushes.length = 0;
  await ali.rest("POST", `/${call.callId}/end`);
  await dial(ali, sana, requestId);
  await wait(150);
  assert.equal(sana.pushes().length, 0, "a signed-out phone is not rung");
});

it("many answers and rejections at the same moment leave exactly one result", async () => {
  const { ali, sana, requestId } = await pair();
  const second = await phone(sana.user);
  for (let round = 0; round < 5; round += 1) {
    const { call } = await dial(ali, sana, requestId);
    const res = await Promise.all([
      sana.rest("POST", `/${call.callId}/accept`), sana.native("POST", `/${call.callId}/accept`),
      second.rest("POST", `/${call.callId}/accept`), second.native("POST", `/${call.callId}/decline`), ali.rest("POST", `/${call.callId}/end`),
    ]);
    assert.equal(res.filter((r) => r.changed).length, 1 + (res[4].changed && res[4].call.status === "failed" ? 1 : 0), JSON.stringify(res));
    const accepted = res.slice(0, 3).filter((r) => r.status === 200);
    assert.ok(!(res[2].status === 200 && (res[0].status === 200 || res[1].status === 200)), "never on two phones");
    assert.ok(accepted.length <= 2);
    if (["ringing", "accepted"].includes((await stored(call.callId)).status)) await ali.rest("POST", `/${call.callId}/end`);
  }
});

it("answered on one phone: the others stop ringing and can't join, listen or hang up", async () => {
  const { ali, sana, requestId } = await pair();
  const other = await phone(sana.user);
  const { call } = await dial(ali, sana, requestId);
  await until(() => other.socket.of("call:incoming").length === 1 && other.pushes("INCOMING_CALL").length, "both phones ring");
  await sana.rest("POST", `/${call.callId}/accept`);
  await until(() => other.pushes("CALL_CANCELLED").length === 1, "the other phone stops");
  assert.equal(other.pushes("CALL_CANCELLED")[0].data.reason, "answered");
  assert.equal(sana.pushes("CALL_CANCELLED").length, 0);
  assert.equal((await other.rest("POST", `/${call.callId}/accept`)).code, "ANSWERED_ELSEWHERE");
  assert.equal((await other.socket.ask("call:join", { callId: call.callId })).reason, "other_device");
  assert.equal((await other.rest("POST", `/${call.callId}/end`)).code, "OTHER_DEVICE");
  await other.rest("POST", `/${call.callId}/connected`);
  assert.equal((await stored(call.callId)).connectedAt, undefined);
  await ali.socket.ask("call:join", { callId: call.callId });
  await sana.socket.ask("call:join", { callId: call.callId });
  ali.socket.emit("call:signal", { callId: call.callId, data: { type: "ice", candidate: { candidate: "secret" } } });
  await until(() => sana.socket.of("call:signal").length, "signal");
  assert.equal(other.socket.of("call:signal").length, 0);
  const stranger = await phone(await user("Stranger"));
  assert.equal((await stranger.socket.ask("call:join", { callId: call.callId })).ok, false);
  stranger.socket.emit("call:signal", { callId: call.callId, data: { type: "offer", sdp: "evil" } });
  ali.socket.emit("call:signal", { callId: call.callId, data: { type: "unknown" } });
  ali.socket.emit("call:signal", { callId: call.callId, data: { type: "offer", sdp: "x".repeat(70000) } });
  await wait(80);
  assert.equal(sana.socket.of("call:signal").length, 1);
  assert.equal((await sana.rest("GET", "/missed")).digest.total, 0, "an answered call is never a missed one");
});

it("one press starts one call, however often the request arrives", async () => {
  const { ali, sana, requestId } = await pair();
  const key = press();
  const res = await Promise.all([1, 2, 3, 4].map(() => dial(ali, sana, requestId, key)));
  assert.equal(new Set(res.map((r) => r.call.callId)).size, 1);
  assert.equal(await M.Call.countDocuments({}), 1);
  await until(() => sana.socket.of("call:incoming").length, "rings");
  assert.equal(sana.socket.of("call:incoming").length, 1);
});

it("both call each other at once: the two calls become one answered call", async () => {
  const { ali, sana, requestId } = await pair();
  const [a, b] = await Promise.all([dial(ali, sana, requestId), dial(sana, ali, requestId)]);
  assert.deepEqual([a.status, b.status], [201, 201], JSON.stringify([a, b]));
  assert.equal(a.call.callId, b.call.callId);
  assert.equal([a, b].filter((r) => r.answered).length, 1);
  assert.equal((await stored(a.call.callId)).status, "accepted");
  assert.equal(await M.Call.countDocuments({}), 1);
});

it("someone in a call is busy, also for calls that start at the same moment", async () => {
  const { ali, sana, requestId } = await pair();
  const [omar, zara] = [await phone(await user("Omar")), await phone(await user("Zara"))];
  const [r2, r3] = [await requestOf(omar.user, sana.user), await requestOf(zara.user, sana.user)];
  const res = await Promise.all([dial(ali, sana, requestId), dial(omar, sana, r2), dial(zara, sana, r3)]);
  assert.deepEqual(res.map((r) => r.status).sort(), [201, 409, 409], JSON.stringify(res));
  for (const r of res.filter((x) => x.status === 409)) assert.deepEqual([r.code, r.call.status], ["BUSY", "busy"]);
  assert.equal(await M.Call.countDocuments({ status: "ringing" }), 1);
  // They called while she was busy, so she missed them
  await until(async () => (await sana.rest("GET", "/missed")).digest.total === 2, "two missed calls");
  // Sana can't start a call of her own while one rings
  const busyOne = res[1].status === 409 ? [omar, r2] : [zara, r3];
  assert.equal((await dial(sana, busyOne[0], busyOne[1])).code, "IN_CALL");
});

it("someone talking to the support team is busy, and can't start a second call", async () => {
  const { ali, sana, requestId } = await pair();
  await M.Support.create({ userId: sana.user._id, status: "active", expiresAt: new Date(), answeredAt: new Date(), agentSeenAt: new Date() });
  assert.equal((await dial(ali, sana, requestId)).code, "BUSY");
  assert.equal((await dial(sana, ali, requestId)).code, "IN_CALL");
});

it("a new call from the same phone replaces the one it left behind", async () => {
  const { ali, sana, requestId } = await pair();
  const first = (await dial(ali, sana, requestId)).call.callId;
  const second = (await dial(ali, sana, requestId)).call.callId;
  assert.notEqual(first, second);
  assert.equal((await stored(first)).endReason, "superseded");
  assert.equal((await sana.rest("GET", "/missed")).digest.total, 0, "calling again at once is one attempt");
  await sana.rest("POST", `/${second}/accept`);
  const other = await phone(ali.user);
  assert.equal((await dial(other, sana, requestId)).code, "IN_CALL", "another phone of the caller can't take over");
  const third = await dial(ali, sana, requestId);
  assert.equal(third.status, 201);
  assert.equal((await stored(second)).status, "failed");
});

it("missed calls are one notification that counts per caller and starts again once seen", async () => {
  const { ali, sana, requestId } = await pair({ phone: { online: false }, sana: { language: "ur" } });
  const omar = await phone(await user("Omar"));
  const r2 = await requestOf(omar.user, sana.user);
  const miss = async (who, req) => {
    const { call } = await dial(who, sana, req);
    await who.rest("POST", `/${call.callId}/end`);
    await until(async () => (await sana.pushes("MISSED_CALLS").at(-1))?.data.at > call.expiresAt - 4000, "digest");
    return call.callId;
  };
  const digest = () => { const d = sana.pushes("MISSED_CALLS").at(-1).data; return [d.total, JSON.parse(d.callers), d.more]; };
  await miss(ali, requestId);
  assert.deepEqual(digest(), ["1", [{ n: "Ali", c: 1 }], "0"]);
  await miss(ali, requestId);
  await miss(ali, requestId);
  await until(() => digest()[0] === "3", "3 from Ali");
  assert.deepEqual(digest(), ["3", [{ n: "Ali", c: 3 }], "0"]);
  await miss(omar, r2);
  await until(() => digest()[0] === "4", "4 in all");
  assert.deepEqual(digest(), ["4", [{ n: "Omar", c: 1 }, { n: "Ali", c: 3 }], "0"]);
  assert.ok(sana.pushes("MISSED_CALLS").every((m) => m.android.collapseKey === "missed_calls" && !m.notification));
  assert.equal(sana.pushes("MISSED_CALLS").length, 4, "one push for each call, none repeated");
  assert.ok(sana.pushes("CALL_CANCELLED").length >= 4);

  // Dismissed at a moment before the last call: that one still counts
  const calls = await M.Call.find({}).sort({ endedAt: 1 }).lean();
  const seen = await sana.native("POST", "/missed/seen", { before: calls[2].endedAt.getTime() });
  assert.equal(seen.seen, 3);
  await until(() => digest()[0] === "1", "only Omar is left");
  await sana.rest("POST", "/missed/seen");
  await until(() => digest()[0] === "0", "the notification goes away on every phone");
  assert.equal((await sana.rest("GET", "/history?missed=1")).calls.length, 4, "the history keeps every one");
  await miss(ali, requestId);
  await until(() => digest()[0] === "1", "counts from one again");
});

it("nobody answers: missed once, whoever notices the end first", async () => {
  const { ali, sana, requestId } = await pair();
  const { call } = await dial(ali, sana, requestId);
  await M.Call.updateOne({ _id: call.callId }, { $set: { expiresAt: new Date(Date.now() - 1) } });
  const lifecycle = require("../services/callLifecycleService");
  const late = await Promise.all([sana.rest("POST", `/${call.callId}/accept`), lifecycle.sweepOnce(), lifecycle.sweepOnce(), sana.native("GET", `/${call.callId}/state`)]);
  assert.equal(late[0].code, "CALL_OVER");
  assert.equal(late[3].call.ringing, false);
  await ali.sees("missed");
  await until(() => sana.pushes("MISSED_CALLS").length, "digest");
  await wait(250);
  assert.equal(sana.pushes("MISSED_CALLS").length, 1);
  assert.deepEqual([(await ali.rest("GET", "/history")).calls[0].outcome, (await sana.rest("GET", "/history")).calls[0].outcome], ["no_answer", "missed"]);
});

it("the phone comes online: a ringing call is shown, a finished one is not", async () => {
  const { ali, sana, requestId } = await pair({ phone: { online: false } });
  const { call } = await dial(ali, sana, requestId);
  let c = await sana.connect();
  await until(() => c.of("call:incoming")[0]?.call.callId === call.callId, "still ringing");
  await ali.rest("POST", `/${call.callId}/end`);
  c.close();
  c = await sana.connect();
  await wait(120);
  assert.equal(c.of("call:incoming").length, 0);
  assert.equal((await sana.native("POST", `/${call.callId}/ringing`)).call.ringing, false);
});

it("a caller whose app disappears stops ringing; a call survives a short drop but not a long one", async () => {
  const { ali, sana, requestId } = await pair();
  const first = (await dial(ali, sana, requestId)).call.callId;
  ali.socket.close();
  await sana.sees("missed");
  assert.equal((await stored(first)).endReason, "caller_lost");

  await ali.connect();
  const id = (await dial(ali, sana, requestId)).call.callId;
  await sana.rest("POST", `/${id}/accept`);
  await sana.rest("POST", `/${id}/connected`);
  await ali.socket.ask("call:join", { callId: id });
  await sana.socket.ask("call:join", { callId: id });
  ali.socket.close();
  await wait(250);
  const again = await ali.connect();
  sana.socket.got.length = 0;
  assert.equal((await again.ask("call:join", { callId: id })).ok, true);
  await until(() => sana.socket.of("call:ready").length, "the other side is told to connect again");
  await wait(700);
  assert.equal((await stored(id)).status, "accepted");
  again.close();
  await sana.sees("completed");
  assert.equal((await stored(id)).endReason, "connection_lost");
});

it("an answered call that never gets audio through is recorded as failed", async () => {
  const { ali, sana, requestId } = await pair();
  const { call } = await dial(ali, sana, requestId);
  await sana.rest("POST", `/${call.callId}/accept`);
  await ali.sees("failed");
  const c = await stored(call.callId);
  assert.deepEqual([c.status, c.endReason, c.durationSeconds], ["failed", "not_connected", 0]);
  assert.equal((await dial(ali, sana, requestId)).status, 201, "both are free again");
});

it("only the two people of an open request can call, not across a block", async () => {
  const { ali, sana, requestId } = await pair();
  const stranger = await phone(await user("Stranger"));
  assert.equal((await dial(stranger, sana, requestId)).code, "NOT_ALLOWED");
  assert.equal((await dial(ali, stranger, requestId)).code, "NOT_ALLOWED");
  assert.equal((await dial(ali, ali, requestId)).code, "NOT_ALLOWED");
  assert.equal((await dial(ali, sana, await requestOf(ali.user, sana.user, "completed_seeker_confirmed"))).code, "NOT_AVAILABLE");
  await M.Block.create({ blockerId: sana.user._id, blockedId: ali.user._id });
  assert.equal((await dial(ali, sana, requestId)).code, "BLOCKED");
  assert.equal((await ali.rest("POST", "", { requestId, toUserId: { $ne: null }, key: press() })).status, 400);
  assert.equal((await ali.rest("POST", "", { requestId, toUserId: String(sana.user._id), key: press() }, {})).status, 401);
  assert.equal(await M.Call.countDocuments({}), 0);
});

it("a phone that changes accounts rings only for the new one, and a dead token is forgotten", async () => {
  const { ali, sana, requestId } = await pair({ phone: { online: false } });
  const next = await phone(await user("Next"), { online: false });
  await next.rest("POST", "/device", { fcmToken: sana.token, platform: "android", hasKey: true });
  await dial(ali, sana, requestId);
  await wait(120);
  assert.equal(pushes.length, 0);
  assert.equal((await next.rest("POST", "/device", { fcmToken: sana.token, platform: "android", hasKey: true })).key, null, "the key it holds stays valid");

  const omar = await phone(await user("Omar"));
  push.setSender(async () => { throw Object.assign(new Error("gone"), { code: "messaging/registration-token-not-registered" }); });
  await dial(omar, next, await requestOf(omar.user, next.user));
  await until(async () => !(await M.Session.findById(next.sid).lean()).callFcmToken, "token removed");
  push.setSender(async (m) => { pushes.push(m); });
});

it("with incoming call notifications switched off only an open app rings", async () => {
  const { ali, sana, requestId } = await pair({ sana: { notificationPrefs: { incomingCalls: false } } });
  const { call } = await dial(ali, sana, requestId);
  await until(() => sana.socket.of("call:incoming").length, "the open app rings");
  await ali.rest("POST", `/${call.callId}/end`);
  await until(() => sana.socket.of("call:missed").at(-1)?.digest.total === 1, "counted in the app");
  assert.equal(sana.pushes("INCOMING_CALL").length + sana.pushes("MISSED_CALLS").length, 0);
});

it("history: every kind of call in one list with pages, and removing is only for oneself", async () => {
  const { ali, sana, requestId } = await pair();
  const day = Date.now() - 86400000;
  const row = (status, i, over = {}) => ({ requestId, callerId: ali.user._id, calleeId: sana.user._id, status, createdAt: new Date(day + i * 1000), updatedAt: new Date(day + i * 1000), ...over });
  await M.Call.insertMany([
    row("completed", 1, { durationSeconds: 65 }), row("missed", 2, { endReason: "expired" }), row("missed", 3, { endReason: "caller_cancelled" }),
    row("rejected", 4), row("busy", 5), row("failed", 6), row("accepted", 7), // 7: from before connections were tracked
  ], { timestamps: false });
  await M.Support.collection.insertMany([
    { userId: ali.user._id, status: "completed", durationSeconds: 30, agentName: "Hina", createdAt: new Date(day + 3500), updatedAt: new Date() },
    { userId: ali.user._id, status: "missed", createdAt: new Date(day + 8000), updatedAt: new Date() },
  ]);
  const all = async (who, q = "") => {
    const rows = [];
    for (let cursor = ""; ;) {
      const p = await who.rest("GET", `/history?limit=2${q}${cursor}`);
      rows.push(...p.calls);
      if (!p.pagination.hasMore) return rows;
      cursor = `&cursor=${p.pagination.nextCursor}`;
    }
  };
  const mine = await all(ali);
  assert.deepEqual(mine.map((c) => `${c.kind[0]}:${c.outcome}`), ["s:no_answer", "p:answered", "p:failed", "p:busy", "p:declined", "s:answered", "p:cancelled", "p:no_answer", "p:answered"]);
  assert.deepEqual((await all(sana)).map((c) => c.outcome), ["answered", "failed", "missed", "declined", "missed", "missed", "answered"]);
  assert.deepEqual((await all(sana, "&missed=1")).map((c) => c.outcome), ["missed", "missed", "missed"]);
  assert.equal((await ali.rest("GET", "/history?cursor=nonsense")).status, 400);

  for (const i of [0, 1]) assert.equal((await ali.rest("DELETE", `/${mine[i]._id}`)).status, 200);
  assert.equal((await sana.rest("DELETE", `/${mine[5]._id}`)).status, 404, "not theirs");
  assert.equal((await all(ali)).length, 7);
  assert.equal((await all(sana)).length, 7);
  const live = (await dial(ali, sana, requestId)).call.callId;
  await ali.rest("DELETE", "/");
  assert.deepEqual((await all(ali)).map((c) => String(c._id)), [live], "a call that is going on stays");
  assert.equal((await all(sana)).length, 8);
});

it("a repeated button press can't flood somebody with calls", async () => {
  const { ali, sana, requestId } = await pair();
  const codes = [];
  for (let i = 0; i < 12; i += 1) codes.push((await dial(ali, sana, requestId)).status);
  assert.deepEqual([codes[0], codes.at(-1)], [201, 429]);
});
