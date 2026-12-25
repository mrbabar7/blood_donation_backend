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
const pkt = require("../utils/pkt");
const { availabilitySwitchOf } = require("../utils/availabilitySwitch");
const { createIdempotency } = require("../middlewares/idempotency");
const { createInApp } = require("../services/requestLifecycle/inApp");

const oid = () => new mongoose.Types.ObjectId();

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

test("new-engine card validates; a request made earlier has none of its fields", () => {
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
  assert.ok(card.validateSync().errors["lc.stage"], "old status names are not stages");

  const old = new DonationRequest({ seekerId: oid(), donorId: oid(), requestedBloodType: "A+", seekerName: "S", seekerPhone: "0300", seekerLocation: { province: "P", city: "C", addressLine: "x" } });
  assert.equal(old.status, "pending");
  assert.equal(old.engine, undefined);
  assert.equal(old.lc, undefined);
  assert.equal(old.toObject().lc, undefined, "no lc on requests made earlier");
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

test("the /v2 router is mounted and serves every request screen", () => {
  const server = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.match(server, /app\.use\("\/v2", requestLifecycleRouter\)/);
  const router = require("../routes/requestLifecycleRouter");
  const routes = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  assert.deepEqual(routes, ["get /engine", "post /requests", "patch /requests/:id", "get /cards/:id", "post /cards/:id/actions/:action", "post /requests/:id/donors", "post /donor/release-all", "get /cards", "get /home", "post /cards/:id/hide", "post /cards/:id/rating", "post /cards/:id/problem-report", "post /cards/:id/evidence", "post /cards/:id/appeal", "get /restrictions", "post /restrictions/:id/appeal", "get /suggestions", "get /campaigns/:id", "post /campaigns/:id/actions/:action", "post /campaigns/:id/units/:unitId/donor", "get /appointments/:id", "post /appointments/:id/date", "post /appointments/:id/units/:unitId/donor"]);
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
