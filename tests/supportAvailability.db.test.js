// Support call availability end to end: real server processes, real Socket.IO clients and a real
// MongoDB. The cluster tests also use a real Redis and are skipped where redis-server is missing.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { fork, spawn, spawnSync } = require("node:child_process");
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const jwt = require("jsonwebtoken");
const { io } = require("socket.io-client");

const TIMES = { SUPPORT_CALL_SWEEP_MS: "300", SUPPORT_AGENT_PING_MS: "250", SUPPORT_AGENT_GRACE_MS: "400", SUPPORT_RING_GRACE_MS: "250" };
const REDIS_PORT = 6391;
let mongod, mongoose, skipReason, redis;
const M = {};
const servers = [];
const sockets = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 200; i += 1) {
    if (await fn()) return;
    await wait(20);
  }
  assert.fail(`timed out: ${what}`);
}

test.before(async () => {
  try {
    mongod = await require("mongodb-memory-server-core").MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${err.message}`.slice(0, 200);
    return;
  }
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "support" });
  M.User = require("../models/userMode");
  M.Session = require("../models/sessionModel");
  M.Admin = require("../models/adminModel");
  M.AdminSession = require("../models/adminSessionModel");
  M.Role = require("../models/roleModel");
  M.Settings = require("../models/platformSettingsModel");
  M.Call = require("../models/supportCallModel");
  if (spawnSync("redis-server", ["--version"]).status === 0) {
    redis = spawn("redis-server", ["--port", String(REDIS_PORT), "--save", "", "--appendonly", "no"], { stdio: "ignore" });
  }
});
test.afterEach(async () => {
  sockets.splice(0).forEach((s) => s.close());
  servers.splice(0).forEach((c) => c.kill("SIGKILL"));
  if (skipReason) return;
  for (const m of Object.values(M)) await m.deleteMany({});
});
test.after(async () => {
  if (redis) redis.kill();
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

async function startServer(env = {}) {
  const child = fork(path.join(__dirname, "helpers/supportServer.js"), {
    env: { ...process.env, ...TIMES, REDIS_URL: "", TEST_MONGO: mongod.getUri(), ...env }, stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  servers.push(child);
  const { port } = await new Promise((ok) => child.once("message", ok));
  return { url: `http://127.0.0.1:${port}`, child };
}
function connect(url, auth) {
  const s = io(url, { transports: ["websocket"], reconnection: false, forceNew: true, auth });
  sockets.push(s);
  s.got = [];
  s.onAny((event, payload) => s.got.push({ event, payload }));
  s.of = (event) => s.got.filter((g) => g.event === event).map((g) => g.payload);
  s.ask = (event, payload) => s.timeout(8000).emitWithAck(event, payload);
  return s;
}
let n = 0;
async function agent(role = "support_agent") {
  n += 1;
  const a = await M.Admin.create({ name: `Agent ${n}`, email: `a${n}@test.local`, password: "x", role, status: "active" });
  const p = { id: String(a._id), session: null, token: "" };
  p.signIn = async () => {
    p.session = await M.AdminSession.create({ adminId: a._id, adminName: a.name });
    p.token = jwt.sign({ adminId: p.id, isAdmin: true, sessionId: String(p.session._id) }, process.env.JWT_SECRET, { expiresIn: 3600 });
  };
  await p.signIn();
  /** Opens the dashboard. `replies: false` is a page that is connected but no longer responds. */
  p.open = async (url, { replies = true, callId } = {}) => {
    const s = connect(url, { adminToken: p.token });
    if (replies) s.on("support_call:ping", (reply) => reply());
    s.on("connect", () => s.emit("admin_join", p.token, { answersPing: true, callId }));
    s.joined = await new Promise((ok) => s.once("admin_joined", ok));
    return s;
  };
  return p;
}
async function caller(url) {
  n += 1;
  const u = await M.User.create({ name: `Caller ${n}`, email: `u${n}@test.local`, phone: `0300${1000000 + n}`, isVerified: true });
  const ses = await M.Session.create({ userId: u._id, refreshTokenHash: `h${n}`, expiresAt: new Date(Date.now() + 86400000) });
  const s = connect(url, { token: jwt.sign({ id: String(u._id), sid: String(ses._id) }, process.env.JWT_SECRET, { expiresIn: 3600 }) });
  await new Promise((ok, no) => { s.once("connect", ok); s.once("connect_error", no); });
  s.watch = async () => {
    s.state = (await s.ask("support_call:watch", {})).state;
    s.on("support_call:availability", (p) => { s.state = p.state; });
    return s.state;
  };
  return s;
}
const sees = (user, state) => until(() => user.state === state, `the app shows ${state}, it shows ${user.state}`);
const it = (name, fn) => test(name, async (t) => (skipReason ? t.skip(skipReason) : fn(t)));

it("follows an agent who signs in, goes away, refreshes and leaves", async () => {
  const { url } = await startServer();
  const user = await caller(url);
  assert.equal(await user.watch(), "unavailable");
  const a = await agent();
  let tab = await a.open(url);
  assert.equal(tab.joined.available, true);
  await sees(user, "available");

  assert.deepEqual(await tab.ask("support_call:set_available", { available: false }), { ok: true, available: false });
  await sees(user, "unavailable");
  assert.equal((await user.ask("support_call:request", {})).reason, "no_agents");

  // Refresh, then a new sign-in: still Away
  tab.close();
  tab = await a.open(url);
  assert.equal(tab.joined.available, false);
  tab.close();
  await a.signIn();
  tab = await a.open(url);
  assert.equal(tab.joined.available, false);
  await wait(700);
  assert.equal(user.state, "unavailable");

  await tab.ask("support_call:set_available", { available: true });
  await sees(user, "available");
  tab.close();
  await sees(user, "unavailable");
  // Users only ever receive the state
  assert.ok(user.of("support_call:availability").every((p) => Object.keys(p).join() === "state"));
});

it("a choice made in one tab shows in the agent's other tab", async () => {
  const { url } = await startServer();
  const a = await agent();
  const one = await a.open(url);
  const two = await a.open(url);
  await one.ask("support_call:set_available", { available: false });
  await until(() => two.of("support_call:status").at(-1)?.available === false, "the second tab");
});

it("only accounts that may take calls count: roles, custom roles, disabled and signed-out accounts", async () => {
  const { url } = await startServer();
  const user = await caller(url);
  await user.watch();
  await M.Role.create({ key: "night_team", name: "Night team", permissions: ["support_calls"], organizationsSplit: true });
  await M.Role.create({ key: "writers", name: "Writers", permissions: ["manage_content"], organizationsSplit: true });
  for (const role of ["engineering_admin", "medical_reviewer", "writers"]) {
    const tab = await (await agent(role)).open(url);
    assert.equal(tab.joined.canTakeCalls, false, role);
    assert.equal((await tab.ask("support_call:accept", { callId: String(new mongoose.Types.ObjectId()) })).reason, "forbidden", role);
  }
  await wait(500);
  assert.equal(user.state, "unavailable");

  for (const role of ["platform_admin", "support_agent", "night_team"]) {
    const tab = await (await agent(role)).open(url);
    assert.equal(tab.joined.canTakeCalls, true, role);
    await sees(user, "available");
    tab.close();
    await sees(user, "unavailable");
  }

  // Each of these happens while the dashboard stays connected
  const a = await agent("night_team");
  const tab = await a.open(url);
  await sees(user, "available");
  await M.Role.updateOne({ key: "night_team" }, { $set: { permissions: ["support_inbox"] } });
  await sees(user, "unavailable");
  await until(() => tab.of("support_call:status").at(-1).canTakeCalls === false, "the dashboard is told");
  await M.Role.updateOne({ key: "night_team" }, { $set: { permissions: ["support_calls"] } });
  await sees(user, "available");
  await M.Admin.updateOne({ _id: a.id }, { $set: { status: "disabled" } });
  await sees(user, "unavailable");
  await M.Admin.updateOne({ _id: a.id }, { $set: { status: "active" } });
  await sees(user, "available");
  await M.AdminSession.updateOne({ _id: a.session._id }, { $set: { revoked: true } });
  await sees(user, "unavailable");
});

it("a session past the idle limit does not count", async () => {
  const { url } = await startServer();
  await M.Settings.create({ autoLockAdminSessionMinutes: 15 });
  const user = await caller(url);
  await user.watch();
  const a = await agent();
  await a.open(url);
  await sees(user, "available");
  await M.AdminSession.updateOne({ _id: a.session._id }, { $set: { lastActivityAt: new Date(Date.now() - 16 * 60000) } });
  await sees(user, "unavailable");
});

it("a dashboard that is connected but not responding does not count", async () => {
  const { url } = await startServer();
  await (await agent()).open(url, { replies: false });
  const user = await caller(url);
  assert.equal(await user.watch(), "unavailable");
  assert.equal((await user.ask("support_call:request", {})).reason, "no_agents");
});

it("turning support calls off in App control shows at once and refuses calls", async () => {
  const { url } = await startServer();
  await (await agent()).open(url);
  const user = await caller(url);
  assert.equal(await user.watch(), "available");
  await M.Settings.create({ supportCallsEnabled: false });
  await sees(user, "disabled");
  assert.equal((await user.ask("support_call:request", {})).reason, "disabled");
});

it("the server decides again when the call is placed", async () => {
  const { url } = await startServer({ SUPPORT_CALL_SWEEP_MS: "60000" }); // no routine check to help
  const a = await agent();
  const tab = await a.open(url);
  const user = await caller(url);
  assert.equal(await user.watch(), "available");
  await M.Admin.updateOne({ _id: a.id }, { $set: { status: "disabled" } });
  const res = await user.ask("support_call:request", {});
  assert.equal(res.ok, false);
  assert.equal(res.reason, "no_agents");
  assert.equal(tab.of("support_call:incoming").length, 0);
  assert.equal((await M.Call.findOne()).status, "missed");
  await sees(user, "unavailable");
});

it("an agent on a call is busy, everywhere, until it ends", async () => {
  const { url } = await startServer();
  const a = await agent();
  const tab = await a.open(url);
  const second = await a.open(url);
  const [one, two] = [await caller(url), await caller(url)];
  await two.watch();
  const { callId } = await one.ask("support_call:request", {});
  await until(() => tab.of("support_call:incoming").length === 1, "ringing");
  assert.equal((await tab.ask("support_call:accept", { callId })).ok, true);
  await sees(two, "busy");
  await until(() => second.of("support_call:status").at(-1).callId === callId, "the other tab shows Busy");
  const refused = await two.ask("support_call:request", {});
  assert.deepEqual([refused.ok, refused.reason, refused.state], [false, "no_agents", "busy"]);
  one.emit("support_call:end", { callId });
  await sees(two, "available");
  await until(() => second.of("support_call:status").at(-1).callId === null, "the other tab is free again");
});

it("one agent can't answer two calls, even at the same moment", async () => {
  const { url } = await startServer();
  const a = await agent();
  const [t1, t2] = [await a.open(url), await a.open(url)];
  const [one, two] = [await caller(url), await caller(url)];
  const c1 = (await one.ask("support_call:request", {})).callId;
  const c2 = (await two.ask("support_call:request", {})).callId;
  const res = await Promise.all([t1.ask("support_call:accept", { callId: c1 }), t2.ask("support_call:accept", { callId: c2 })]);
  assert.deepEqual(res.map((r) => r.ok).sort(), [false, true]);
  assert.equal(res.find((r) => !r.ok).reason, "busy");
  // Nobody else is free, so the other caller stops ringing instead of waiting out the minute
  const waiting = res[0].ok ? two : one;
  await until(() => waiting.of("support_call:ended").some((p) => p.reason === "no_agents"), "ringing stops");
});

it("a caller keeps ringing through a dashboard refresh, and the agent hears the call after it", async () => {
  const { url } = await startServer({ SUPPORT_RING_GRACE_MS: "900" });
  const a = await agent();
  const tab = await a.open(url);
  const user = await caller(url);
  const { callId } = await user.ask("support_call:request", {});
  tab.close();
  const back = await a.open(url);
  await until(() => back.of("support_call:incoming").length === 1, "ringing again");
  await wait(1200);
  assert.equal(back.of("support_call:incoming").length, 1);
  assert.equal(user.of("support_call:ended").length, 0);
  assert.equal((await back.ask("support_call:accept", { callId })).ok, true);
});

it("a live call survives a short drop of the dashboard, and ends when it stays away", async () => {
  const { url } = await startServer({ SUPPORT_AGENT_GRACE_MS: "600" });
  const a = await agent();
  const tab = await a.open(url);
  const user = await caller(url);
  const { callId } = await user.ask("support_call:request", {});
  await tab.ask("support_call:accept", { callId });
  tab.close();
  const back = await a.open(url, { callId });
  assert.equal(back.joined.callId, callId);
  await wait(900);
  assert.equal(user.of("support_call:ended").length, 0);
  user.emit("support_call:offer", { callId, sdp: "x" });
  await until(() => back.of("support_call:offer").length === 1, "signalling reaches the new connection");
  back.close();
  await until(() => user.of("support_call:ended")[0]?.reason === "agent_disconnected", "the call ends");
  // Coming back too late: the page is told the call is over, and can't take someone else's
  assert.equal((await a.open(url, { callId })).joined.callId, null);
  const c2 = (await user.ask("support_call:request", {})).callId;
  const other = await agent();
  assert.equal((await other.open(url, { callId: c2 })).joined.callId, null);
});

const cluster = (name, fn) => it(name, async (t) => {
  if (!redis) return t.skip("redis-server is not installed");
  const env = { REDIS_URL: `redis://127.0.0.1:${REDIS_PORT}` };
  return fn(await startServer(env), await startServer(env));
});

cluster("two servers: an agent on one is seen, rung and busy on the other", async (A, B) => {
  const a = await agent();
  const user = await caller(B.url);
  const other = await caller(B.url);
  assert.equal(await other.watch(), "unavailable");
  const tab = await a.open(A.url);
  await sees(other, "available");
  const { callId } = await user.ask("support_call:request", {});
  await until(() => tab.of("support_call:incoming").length === 1, "rings across servers");
  assert.equal((await tab.ask("support_call:accept", { callId })).ok, true);
  await until(() => user.of("support_call:accepted").length === 1, "accepted across servers");
  await sees(other, "busy");
  tab.emit("support_call:end", { callId });
  await sees(other, "available");
  await tab.ask("support_call:set_available", { available: false });
  await sees(other, "unavailable");
});

cluster("two servers: when the agent's server stops suddenly, nobody stays available or busy", async (A, B) => {
  const a = await agent();
  const tab = await a.open(A.url);
  const user = await caller(B.url);
  await user.watch();
  await sees(user, "available");
  const { callId } = await user.ask("support_call:request", {});
  await tab.ask("support_call:accept", { callId });
  A.child.kill("SIGKILL");
  await until(async () => (await M.Call.findById(callId)).status === "completed", "the abandoned call is closed");
  await until(() => user.state !== "available" && user.state !== "busy", "not available");
  const back = await a.open(B.url);
  assert.equal(back.joined.available, true);
  await sees(user, "available");
});

it("two servers without Redis: neither claims the other's agents, or ends the other's calls", async () => {
  const A = await startServer();
  const B = await startServer();
  const a = await agent();
  const tab = await a.open(A.url);
  const here = await caller(A.url);
  const there = await caller(B.url);
  assert.equal(await here.watch(), "available");
  assert.equal(await there.watch(), "unavailable");
  const { callId } = await here.ask("support_call:request", {});
  await wait(900);
  assert.equal(here.of("support_call:ended").length, 0);
  await tab.ask("support_call:accept", { callId });
  await wait(1800);
  assert.equal((await M.Call.findById(callId)).status, "active");
});

it("a caller who deletes their account mid-call frees the agent", async () => {
  const { url, child } = await startServer();
  const tab = await (await agent()).open(url);
  const user = await caller(url);
  const other = await caller(url);
  await other.watch();
  const { callId } = await user.ask("support_call:request", {});
  await tab.ask("support_call:accept", { callId });
  await sees(other, "busy");
  child.send({ deleted: String((await M.Call.findById(callId)).userId) });
  await sees(other, "available");
});

it("a caller whose phone changes network keeps ringing and gets the answer; one who stays away stops ringing", async () => {
  const { url } = await startServer({ SUPPORT_CALLER_GRACE_MS: "500" });
  const a = await agent();
  const tab = await a.open(url);
  const user = await caller(url);
  const { callId } = await user.ask("support_call:request", {});
  user.close();
  const back = connect(url, user.auth);
  await until(() => back.connected, "connected again");
  assert.equal((await back.ask("support_call:resume", { callId })).status, "ringing");
  await wait(700);
  assert.equal((await tab.ask("support_call:accept", { callId })).ok, true);
  await until(() => back.of("support_call:accepted").length === 1, "answered");
  assert.equal((await back.ask("support_call:resume", { callId })).status, "active");
  const stranger = await caller(url);
  assert.equal((await stranger.ask("support_call:resume", { callId })).ok, false);
  back.emit("support_call:end", { callId });
  await until(() => back.of("call:history:update").at(-1)?.call.outcome === "answered", "the call history follows");
  assert.equal((await back.ask("support_call:resume", { callId })).ok, false);

  await until(async () => (await stranger.ask("support_call:request", {})).ok, "free again");
  stranger.close();
  await until(async () => (await M.Call.findOne({ status: "cancelled" }))?.endReason === "caller_cancelled", "given up");
});
