// Phase 1, Step 1: foundation of the new Request Lifecycle engine (engine "v2").
// No database: models are validated in memory, query middleware is run on real
// Mongoose Query objects without executing them, stores are in-memory fakes.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const mongoose = require("mongoose");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { DonationRequest, Donor } = require("../models/formModel");
const BloodRequest = require("../models/bloodRequestModel");
const RequestUnit = require("../models/requestUnitModel");
const Notification = require("../models/notificationModel");
const statuses = require("../services/requestLifecycle/statuses");
const legacy = require("../services/donationLifecycle/constants");
const pkt = require("../utils/pkt");
const { availabilitySwitchOf } = require("../utils/availabilitySwitch");
const { createLifecycleFlag, createLifecycleAccess, requireLifecycleV2 } = require("../services/requestLifecycle/flag");
const { createIdempotency } = require("../middlewares/idempotency");
const { createInApp } = require("../services/requestLifecycle/inApp");

const oid = () => new mongoose.Types.ObjectId();
const runPre = (schema, op, ctx) => {
  const hooks = schema.s.hooks._pres.get(op) || [];
  hooks.filter((h) => /legacy/i.test(h.fn.name)).forEach((h) => h.fn.call(ctx));
  return ctx;
};

// ---------------------------------------------------------------- status fixture
test("status vocabulary: shared fixture unchanged and complete (FD 4.1, 4.2)", () => {
  const sha = crypto.createHash("sha256").update(fs.readFileSync(path.join(__dirname, "../services/requestLifecycle/statuses.json"))).digest("hex");
  assert.equal(sha, statuses.STATUS_FIXTURE_SHA256, "statuses.json changed: update the app copy and both hashes");
  assert.deepEqual([...statuses.STAGES], ["pending", "accepted", "seeker_selected", "arrangement_confirmed", "donation_started", "needs_attention"]);
  assert.equal(statuses.FINALS.length, 19, "19 final card statuses in FD 4.2");
  assert.ok(statuses.FINALS.includes("completed_seeker_confirmed") && statuses.FINALS.includes("completed_admin_verified"));
  assert.ok(!statuses.FINALS.includes("replaced"), "there is no Replaced status (OC-1)");
  assert.deepEqual([...statuses.HOLD_REASONS], ["donor_busy", "unit_being_arranged"]);
  for (const s of [...statuses.fixture.stages, ...statuses.fixture.finals])
    assert.ok(statuses.fixture.families[s.family], `${s.key} has a colour family`);
  assert.ok(statuses.fixture.families.on_hold);
});

test("model enums match the shared vocabulary", () => {
  const lc = DonationRequest.schema.path("lc").schema;
  assert.deepEqual(lc.path("stage").enumValues.filter(Boolean), [...statuses.STAGES]);
  assert.deepEqual(lc.path("label").enumValues.filter(Boolean), [...statuses.LABELS]);
  const hold = lc.path("holdReasons");
  assert.deepEqual((hold.embeddedSchemaType || hold.caster).enumValues, [...statuses.HOLD_REASONS]);
});

// ---------------------------------------------------------------- TB-1 isolation
test("TB-1: legacy status list gains only 'lifecycle_v2'; legacy engine constants never include it", () => {
  const enumValues = DonationRequest.schema.path("status").enumValues;
  assert.ok(enumValues.includes("lifecycle_v2"));
  assert.equal(enumValues.length, 16);
  for (const [name, v] of Object.entries(legacy)) {
    if (Array.isArray(v)) assert.ok(!v.includes("lifecycle_v2"), name);
    else if (v && typeof v === "object") assert.ok(!Object.values(v).includes("lifecycle_v2"), name);
  }
});

test("TB-1: legacy queries are blind to new-engine cards", () => {
  const seekerId = oid();
  const guarded = (q) => runPre(DonationRequest.schema, q.op, q).getFilter();
  // user-scoped legacy reads get the exclusion
  assert.deepEqual(guarded(DonationRequest.find({ seekerId })).status, { $ne: "lifecycle_v2" });
  assert.deepEqual(guarded(DonationRequest.countDocuments({ donorId: seekerId })).status, { $ne: "lifecycle_v2" });
  assert.deepEqual(guarded(DonationRequest.updateMany({ expireAt: { $ne: null } }, { $set: { expireAt: null } })).status, { $ne: "lifecycle_v2" });
  // queries that already name a status, an _id or the engine are left as written
  assert.deepEqual(guarded(DonationRequest.find({ seekerId, status: { $in: ["pending"] } })).status, { $in: ["pending"] });
  assert.equal(guarded(DonationRequest.findOne({ _id: seekerId })).status, undefined, "lookup by id finds any card (chat, calls)");
  assert.equal(guarded(DonationRequest.find({ engine: "v2" })).status, undefined);
  assert.deepEqual(guarded(DonationRequest.find({ seekerId, status: undefined })).status, { $ne: "lifecycle_v2" }, "an undefined status filter still gets the guard");
  // explicit opt-in
  assert.equal(guarded(DonationRequest.find({ seekerId }).setOptions({ includeLifecycleV2: true })).status, undefined);
  // aggregate pipelines start with the exclusion
  const agg = DonationRequest.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]);
  runPre(DonationRequest.schema, "aggregate", agg);
  assert.deepEqual(agg.pipeline()[0], { $match: { status: { $ne: "lifecycle_v2" } } });
  const optIn = DonationRequest.aggregate([{ $group: { _id: "$status" } }]).option({ includeLifecycleV2: true });
  runPre(DonationRequest.schema, "aggregate", optIn);
  assert.equal(optIn.pipeline().length, 1);
});

test("new-engine card validates; legacy request is untouched by the new fields", () => {
  const card = new DonationRequest({
    seekerId: oid(), donorId: oid(), requestedBloodType: "A+", seekerName: "S", seekerPhone: "0300",
    seekerLocation: { province: "Punjab", city: "Lahore", addressLine: "x" },
    status: "lifecycle_v2", engine: "v2",
    lc: { method: "simple", parentRequestId: oid(), unitId: oid() },
  });
  assert.equal(card.validateSync(), undefined);
  assert.equal(card.lc.stage, "pending");
  assert.equal(card.lc.version, 0);
  assert.deepEqual([...card.lc.holdReasons], []);
  card.lc.stage = "locked";
  assert.ok(card.validateSync().errors["lc.stage"], "legacy names are not new-engine stages");

  const old = new DonationRequest({ seekerId: oid(), donorId: oid(), requestedBloodType: "A+", seekerName: "S", seekerPhone: "0300", seekerLocation: { province: "P", city: "C", addressLine: "x" } });
  assert.equal(old.status, "pending");
  assert.equal(old.engine, undefined);
  assert.equal(old.lc, undefined);
  assert.equal(old.toObject().lc, undefined, "no lc written on legacy requests");
});

test("parent request and Unit models", () => {
  const r = new BloodRequest({ seekerId: oid(), method: "simple", bloodGroup: "O-" });
  assert.equal(r.validateSync(), undefined);
  assert.equal(r.validity.hours, 24, "Simple validity defaults to 24h");
  r.validity.hours = 200;
  assert.ok(r.validateSync().errors["validity.hours"], "at most 7 days");
  r.validity.hours = 12;
  assert.ok(r.validateSync().errors["validity.hours"], "at least 24h");
  const u = new RequestUnit({ requestId: r._id });
  assert.equal(u.validateSync(), undefined);
  assert.equal(u.state, "open");
});

// ---------------------------------------------------------------- TB-6 notifications
test("TB-6: notifications accept an event key; old notifications stay valid; one row per recipient and key", async () => {
  assert.equal(new Notification({ userId: oid(), message: "old style" }).validateSync(), undefined);
  const idx = Notification.schema.indexes().find(([k]) => k.userId === 1 && k.eventKey === 1);
  assert.ok(idx && idx[1].unique && idx[1].partialFilterExpression);

  const rows = [];
  const Fake = {
    updateOne: async (filter, update, opts) => {
      const hit = rows.find((r) => String(r.userId) === String(filter.userId) && r.eventKey === filter.eventKey);
      if (hit) return { upsertedCount: 0 };
      assert.ok(opts.upsert);
      rows.push({ ...update.$setOnInsert });
      return { upsertedCount: 1, upsertedId: `row${rows.length}` };
    },
  };
  const inApp = createInApp({ Notification: Fake });
  const u = oid();
  assert.deepEqual(await inApp.recordOnce({ userId: u, eventKey: "card:1:accepted", title: "Accepted" }), { created: true, id: "row1" });
  assert.deepEqual(await inApp.recordOnce({ userId: u, eventKey: "card:1:accepted", title: "Accepted" }), { created: false, id: null });
  await inApp.recordOnce({ userId: oid(), eventKey: "card:1:accepted", title: "Accepted" });
  assert.equal(rows.length, 2, "both parties, once each");
  assert.equal(rows[0].category, "lifecycle");
});

// ---------------------------------------------------------------- PKT
test("PKT helpers: UTC+5, day boundaries and clock", () => {
  const t = new Date("2026-12-20T19:30:00Z"); // 00:30 on 21 Dec in Pakistan
  assert.deepEqual(pkt.pktParts(t), { year: 2026, month: 12, day: 21, hour: 0, minute: 30 });
  assert.equal(pkt.pktDateKey(t), "2026-12-21");
  assert.equal(pkt.startOfPktDay(t).toISOString(), "2026-12-20T19:00:00.000Z");
  assert.equal(pkt.endOfPktDay(t).toISOString(), "2026-12-21T19:00:00.000Z");
  assert.equal(pkt.formatPktClock(t), "12:30 AM");
  assert.equal(pkt.formatPktClock(new Date("2026-12-20T10:05:00Z")), "3:05 PM");
  assert.equal(pkt.pktDateKey(new Date("2026-12-20T18:59:59Z")), "2026-12-20");
});

// ---------------------------------------------------------------- TB-4 availability switch
test("TB-4: availability switch derived without migrating donors", () => {
  const now = new Date("2026-12-20T12:00:00Z");
  const future = new Date("2027-02-01T00:00:00Z");
  assert.equal(availabilitySwitchOf({ isAvailable: true }, now), true);
  assert.equal(availabilitySwitchOf({ isAvailable: false }, now), false);
  assert.equal(availabilitySwitchOf({ isAvailable: false, nextAvailableDate: future }, now), true, "resting donors keep their choice ON");
  assert.equal(availabilitySwitchOf({ isAvailable: true, availabilitySwitch: false }, now), false, "an explicit choice wins");
  assert.equal(new Donor({}).availabilitySwitch, null, "no value stored until the donor uses the switch");
});

// ---------------------------------------------------------------- switch OFF by default
test("REQUEST_LIFECYCLE_V2 is OFF unless explicitly enabled; it never fails open", async () => {
  const mk = (loadFlag, env = {}) => createLifecycleFlag({ loadFlag, env, cacheMs: 0 });
  assert.equal(await mk(async () => null).isEnabled(), false, "no flag document");
  assert.equal(await mk(async () => { throw new Error("db down"); }).isEnabled(), false, "lookup error");
  for (const status of ["internal", "beta", "off"]) assert.equal(await mk(async () => ({ status })).isEnabled(), false, status);
  assert.equal(await mk(async () => ({ status: "ga" })).isEnabled(), true);
  assert.equal(await mk(async () => ({ status: "ga" }), { REQUEST_LIFECYCLE_V2: "off" }).isEnabled(), false, "env off wins");
  assert.equal(await mk(async () => null, { REQUEST_LIFECYCLE_V2: "on" }).isEnabled(), true);
});

test("new-engine endpoints answer 404 while the switch is off", async () => {
  const prev = process.env.REQUEST_LIFECYCLE_V2;
  process.env.REQUEST_LIFECYCLE_V2 = "off";
  const res = { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  let reached = false;
  await requireLifecycleV2({}, res, () => (reached = true));
  if (prev === undefined) delete process.env.REQUEST_LIFECYCLE_V2; else process.env.REQUEST_LIFECYCLE_V2 = prev;
  assert.equal(reached, false);
  assert.equal(res.code, 404);
  assert.equal(res.body.code, "LIFECYCLE_V2_OFF");
});

test("after the switch goes off, only the people of an existing request still reach it", async () => {
  const run = async ({ on = false, has, user = { id: "u1" } }) => {
    const res = { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    let next = "not called";
    const hasRequests = typeof has === "function" ? has : async (id) => id === "u1" && has;
    await createLifecycleAccess({ isEnabled: async () => on, hasRequests })({ user }, res, (err) => (next = err || "passed"));
    return { res, next };
  };
  assert.equal((await run({ on: true, has: false })).next, "passed");
  assert.equal((await run({ has: true })).next, "passed");
  const stranger = await run({ has: false });
  assert.equal(stranger.next, "not called");
  assert.equal(stranger.res.body.code, "LIFECYCLE_V2_OFF");
  const boom = new Error("db down");
  assert.equal((await run({ has: async () => { throw boom; } })).next, boom, "a failed lookup is an error, never 'not available'");
});

test("legacy guard: a status filter that only excludes statuses is guarded; exact statuses are not", () => {
  const g = DonationRequest.needsLegacyGuard;
  assert.equal(g({ seekerId: 1, status: { $nin: ["pending"] } }), true);
  assert.equal(g({ seekerId: 1, status: { $ne: "pending" } }), true);
  assert.equal(g({ seekerId: 1, status: { $exists: true } }), true);
  assert.equal(g({ seekerId: 1, status: /./ }), true);
  assert.equal(g({ seekerId: 1, status: "pending" }), false);
  assert.equal(g({ seekerId: 1, status: { $in: ["pending"] } }), false);
  assert.equal(g({ engine: "v2", status: { $ne: "x" } }), false);
  assert.equal(g({ status: { $ne: "x" } }, { includeLifecycleV2: true }), false);
});

test("the /v2 router is mounted; only the engine probe is outside the switch", () => {
  const server = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.match(server, /app\.use\("\/v2", requestLifecycleRouter\)/);
  const router = require("../routes/requestLifecycleRouter");
  const routes = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  // Step 3 added create, edit, read and respond (tests/lifecycleV2CreateRespond.test.js
  // checks that each one is behind sign-in and the switch).
  assert.deepEqual(routes, ["get /engine", "post /requests", "patch /requests/:id", "get /cards/:id", "post /cards/:id/actions/:action", "post /requests/:id/donors", "post /donor/release-all", "get /cards", "get /home", "post /cards/:id/problem-report", "post /cards/:id/evidence", "post /cards/:id/appeal", "get /restrictions", "post /restrictions/:id/appeal", "get /suggestions", "get /campaigns/:id", "post /campaigns/:id/actions/:action", "post /campaigns/:id/units/:unitId/donor", "get /appointments/:id", "post /appointments/:id/date", "post /appointments/:id/units/:unitId/donor"]);
});

// ---------------------------------------------------------------- idempotency
test("Idempotency-Key: first call runs, repeats replay, conflicts are refused", async () => {
  const rows = [];
  const Store = {
    create: async (doc) => {
      if (rows.some((r) => String(r.userId) === String(doc.userId) && r.key === doc.key)) throw Object.assign(new Error("dup"), { code: 11000 });
      rows.push({ ...doc, state: "pending" });
    },
    findOne: (f) => ({ lean: async () => rows.find((r) => String(r.userId) === String(f.userId) && r.key === f.key) || null }),
    updateOne: async (f, u) => Object.assign(rows.find((r) => r.key === f.key), u.$set),
    deleteOne: async (f) => rows.splice(rows.findIndex((r) => r.key === f.key), 1),
  };
  const mw = createIdempotency({ Store });
  const user = { _id: oid() };
  const mkReq = (key, p = "/cards/:id/actions/accept", params = { id: "c1" }) => ({ headers: { "idempotency-key": key }, user, method: "POST", baseUrl: "/v2", route: { path: p }, params });
  const mkRes = () => ({ statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; }, set(k, v) { this.headers[k] = v; return this; }, json(b) { this.body = b; return this; } });

  let runs = 0;
  const handler = (req, res) => { runs++; res.status(201).json({ ok: true, n: runs }); };
  const call = async (req) => { const res = mkRes(); await mw(req, res, () => handler(req, res)); await new Promise((r) => setImmediate(r)); return res; };

  const r1 = await call(mkReq("key-12345678"));
  const r2 = await call(mkReq("key-12345678"));
  assert.equal(runs, 1, "handler ran once");
  assert.deepEqual([r2.statusCode, r2.body, r2.headers["Idempotent-Replay"]], [201, { ok: true, n: 1 }, "true"]);
  assert.equal(r1.statusCode, 201);

  const reuse = await call(mkReq("key-12345678", "/cards/:id/actions/cant_help_now"));
  assert.equal(reuse.statusCode, 422);
  const missing = await call({ ...mkReq(""), headers: {} });
  assert.equal(missing.statusCode, 400);

  rows.push({ userId: user._id, key: "busy-12345678", route: 'POST /v2/cards/:id/actions/accept:{"id":"c1"}', state: "pending" });
  assert.equal((await call(mkReq("busy-12345678"))).statusCode, 409);

  const failing = (req, res) => res.status(500).json({ ok: false });
  const res5 = mkRes();
  await mw(mkReq("fail-12345678"), res5, () => failing(null, res5));
  await new Promise((r) => setImmediate(r));
  assert.ok(!rows.some((r) => r.key === "fail-12345678"), "a server error is not stored, so a retry runs again");
});
