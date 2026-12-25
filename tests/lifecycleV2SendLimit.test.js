// The donor contact limit: 100 donors per user in any hour (services/requestLifecycle/sendLimit.js).
// What counts, what does not, and what the user is told. In-memory repository, fake clock;
// the race tests against a real MongoDB are in lifecycleV2Races.db.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { makeWorld, T0, H } = require("./helpers/lifecycleWorld");
const { summary, LIMIT } = require("../services/requestLifecycle/sendLimit");
const { createIdempotency } = require("../middlewares/idempotency");

const MIN = 60 * 1000;
const donors = (w, from, n) => Array.from({ length: n }, (_, i) => w.addDonor(from + i)._id);
const simple = (w, donorId) => w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId, bloodGroup: "O+" } });
const streak = (w, donorIds, units = donorIds.length) =>
  w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "streak", bloodGroup: "O+", units, donorIds } });
const appointment = (w, donorIds) =>
  w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "appointment", bloodGroup: "O+", date: "2026-01-10", units: donorIds.length, donorIds } });
const quota = async (w, userId = w.seeker) => (await w.svc.getSendLimit({ userId })).sendLimit;
const ok = (r) => (assert.equal(r.ok, true, r.code), r);

test("counts donors, not requests: 1 for Simple, 20 for a 20-unit Streak, 50 for 50 units", async () => {
  const w = makeWorld();
  assert.deepEqual(await quota(w), { limit: 100, windowMinutes: 60, used: 0, remaining: 100, nextFreeAt: null, resetsAt: null, availableAt: null });
  ok(await simple(w, "donor1"));
  assert.equal((await quota(w)).used, 1);
  ok(await streak(w, donors(w, 100, 20)));
  assert.equal((await quota(w)).used, 21);
  ok(await streak(w, donors(w, 200, 20)));
  ok(await streak(w, donors(w, 300, 10)));
  ok(await appointment(w, donors(w, 400, 3)));
  const q = await quota(w);
  assert.deepEqual([q.used, q.remaining], [54, 46]);
});

test("units without a donor cost nothing; added and replacement donors count when sent", async () => {
  const w = makeWorld();
  const [a, b, c, d, e] = donors(w, 100, 5);
  const s = ok(await streak(w, [a, b], 5));
  assert.equal((await quota(w)).used, 2);
  const open = s.campaign.units.find((u) => u.state === "open");
  ok(await w.svc.findAnotherDonor({ seekerUserId: w.seeker, requestId: s.request.id, unitId: open.id, body: { donorId: c } }));
  assert.equal((await quota(w)).used, 3);
  const r = ok(await simple(w, d));
  ok(await w.svc.addDonor({ seekerUserId: w.seeker, requestId: r.request.id, body: { donorId: e } }));
  assert.equal((await quota(w)).used, 5);
  // Cancelling does not give the place back: the donor was contacted
  ok(await w.svc.act({ userId: w.seeker, cardId: r.card.id, action: "cancel_request", body: {} }));
  assert.equal((await quota(w)).used, 5);
});

test("a send that is refused costs nothing", async () => {
  const w = makeWorld();
  const [a, b, c] = donors(w, 100, 3);
  ok(await simple(w, a));
  assert.equal((await simple(w, a)).code, "ALREADY_REQUESTED");
  assert.equal((await simple(w, "nobody")).code, "DONOR_NOT_FOUND");
  // The same donor in the same moment from another device: the database refuses the second
  w.repo.failNextCreateWithDuplicate = true;
  assert.equal((await simple(w, b)).code, "ALREADY_REQUESTED");
  assert.equal((await quota(w)).used, 1);
  // A donor of a campaign who can't be asked is skipped and not counted
  w.db.donors.find((d) => d._id === c).availabilitySwitch = false;
  const s = ok(await streak(w, [b, c]));
  assert.equal(s.skipped.length, 1);
  assert.equal((await quota(w)).used, 2);
});

test("a server error gives the unsent places back", async () => {
  const w = makeWorld();
  const create = w.repo.createCard;
  let n = 0;
  w.repo.createCard = async (...a) => {
    if ((n += 1) === 3) throw new Error("db down");
    return create(...a);
  };
  await assert.rejects(streak(w, donors(w, 100, 10)), /db down/);
  assert.equal((await quota(w)).used, 2);
});

test("at the limit nothing is sent, and the refusal says how many are left and when", async () => {
  const w = makeWorld();
  for (let i = 0; i < 4; i += 1) {
    ok(await streak(w, donors(w, 1000 + i * 100, 20)));
    w.clock.now += 5 * MIN;
  }
  ok(await streak(w, donors(w, 2000, 10)));
  const before = [w.db.requests.length, w.db.cards.length];
  const no = await streak(w, donors(w, 3000, 20));
  assert.deepEqual([no.ok, no.status, no.code, no.requested, no.sendLimit.remaining], [false, 429, "SEND_LIMIT_REACHED", 20, 10]);
  // 10 more places are needed: they free when the first campaign's hour ends
  assert.equal(no.sendLimit.availableAt, new Date(T0 + H).toISOString());
  assert.deepEqual([w.db.requests.length, w.db.cards.length], before);
  assert.equal((await quota(w)).used, 90);
  // The app can ask when a given number of donors fits
  const ask = async (n) => (await w.svc.getSendLimit({ userId: w.seeker, donors: n })).sendLimit.availableAt;
  assert.deepEqual([await ask("10"), await ask("31")], [null, new Date(T0 + H + 5 * MIN).toISOString()]);
  // Fewer donors still fit
  ok(await streak(w, donors(w, 4000, 10)));
  assert.equal((await quota(w)).remaining, 0);
  assert.equal((await simple(w, "donor1")).code, "SEND_LIMIT_REACHED");
  // Another user is not affected
  const other = w.addSeeker("user-other");
  ok(await w.svc.createSimpleRequest({ seekerUserId: other, body: { donorId: "donor1", bloodGroup: "O+" } }));
  assert.equal((await quota(w, other)).used, 1);
});

test("the hour rolls: places free one hour after their own request, never earlier", async () => {
  const w = makeWorld();
  ok(await streak(w, donors(w, 100, 2)));
  w.clock.now = T0 + 59 * MIN;
  for (let i = 0; i < 4; i += 1) ok(await streak(w, donors(w, 1000 + i * 100, 20)));
  ok(await streak(w, donors(w, 2000, 18)));
  w.clock.now = T0 + H - 1;
  assert.equal((await simple(w, "donor1")).code, "SEND_LIMIT_REACHED");
  w.clock.now = T0 + H;
  const q = await quota(w);
  assert.deepEqual([q.used, q.remaining, q.nextFreeAt, q.resetsAt], [98, 2, new Date(T0 + 119 * MIN).toISOString(), new Date(T0 + 119 * MIN).toISOString()]);
  assert.equal((await streak(w, donors(w, 3000, 3))).code, "SEND_LIMIT_REACHED");
  ok(await simple(w, "donor1"));
});

test("asking more donors at once than the whole limit has no time to wait for", () => {
  const q = summary([], new Date(T0), LIMIT + 1);
  assert.deepEqual([q.remaining, q.availableAt], [LIMIT, null]);
});

test("a refused user is told once, in their language, when they can send again", async () => {
  const w = makeWorld();
  for (let i = 0; i < 5; i += 1) ok(await streak(w, donors(w, 1000 + i * 100, 20)));
  await simple(w, "donor1");
  await simple(w, "donor1");
  const told = () => w.db.notes.filter((n) => n.data.event === "send_limit_open");
  assert.equal(await w.svc.notifySendLimitOpen(), 0);
  w.clock.now = T0 + H;
  w.db.urdu.add(w.seeker);
  assert.equal(await w.svc.notifySendLimitOpen(), 1);
  assert.equal(await w.svc.notifySendLimitOpen(), 0);
  assert.equal(told().length, 1);
  assert.match(told()[0].title, /عطیہ دہندگان/);
  assert.equal(w.db.pushes.filter((p) => p.data.event === "send_limit_open").length, 1);
});

test("a call refused with 429 can be repeated later with the same Idempotency-Key", async () => {
  const rows = new Map();
  const Store = {
    create: async (d) => {
      if (rows.has(d.key)) throw Object.assign(new Error("dup"), { code: 11000 });
      rows.set(d.key, { ...d, state: "pending" });
    },
    findOne: ({ key }) => ({ lean: async () => rows.get(key) || null }),
    updateOne: async ({ key }, u) => Object.assign(rows.get(key), u.$set),
    deleteOne: async ({ key }) => rows.delete(key),
  };
  const mw = createIdempotency({ Store });
  const call = async (status) => {
    let ran = false;
    const res = { statusCode: 200, set() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await mw({ headers: { "idempotency-key": "same-key-1" }, user: { _id: "u1" }, method: "POST", route: { path: "/requests" }, params: {} }, res, () => {
      ran = true;
      res.status(status).json({ status });
    });
    await new Promise((r) => setImmediate(r));
    return { ran, code: res.statusCode };
  };
  assert.deepEqual(await call(429), { ran: true, code: 429 });
  assert.deepEqual(await call(201), { ran: true, code: 201 });
  assert.deepEqual(await call(201), { ran: false, code: 201 });
});
