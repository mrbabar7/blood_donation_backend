// Holding bags for a request on a real MongoDB replica set: races for the last bags,
// handing over against cancelling, failures half way, a lost reply from the database, and a
// long mixed run. After every test the history must agree with the stock.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const h = require("./helpers/orgHarness")({ dbName: "bloodholds", replicaSet: true });
const b = require("./helpers/bloodBank")(h);
b.holdsOnly = true;

const HOUR = 3600e3;
const newId = () => new mongoose.Types.ObjectId();
let holds, run, once, x;

/** A bank with `units` cleared O+ red cell bags. */
async function setup(units = 3, over = {}) {
  holds = require("../services/bloodBank/holds");
  ({ run, once } = require("../services/bloodBank/transaction"));
  const o = await h.approvedOrg(await h.makeAdmin());
  x = { ...o, bid: o.branch._id };
  x.batchId = await b.stock(o.user, o.orgId, x.bid, { units, ...over });
  return x;
}
const base = (over = {}) => ({ organizationId: x.org._id, branchId: x.bid, bloodGroup: "O+", component: "red_cells", until: Date.now() + 6 * HOUR, actor: x.user, ...over });
const act = (name, args) => run((s) => holds[name](s, base(args)));
const hold = (args) => act("hold", args);
const units = (f = {}) => b.models().Unit.find({ branchId: x.bid, ...f }).sort({ number: 1 }).lean();
/** { ok: 3, NOT_ENOUGH_UNITS: 37 } */
async function tally(promises) {
  const out = {};
  for (const r of await Promise.allSettled(promises)) {
    const k = r.status === "fulfilled" ? "ok" : r.reason.code || r.reason.message;
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}
const same = async (fn, before) => assert.equal(await fn(), before, "nothing was saved");
const everything = async () => JSON.stringify(await Promise.all(Object.values(b.models()).map((M) => M.find({}).sort({ _id: 1 }).lean())));

test("40 staff take the last 3 bags at the same moment: 3 succeed", async (t) => {
  if (h.skip(t)) return;
  await setup(3);
  const r = await tally(Array.from({ length: 40 }, () => hold({ requestId: newId(), units: 1 })));
  assert.deepEqual(r, { ok: 3, NOT_ENOUGH_UNITS: 37 });
  assert.deepEqual(await b.states({ branchId: x.bid }), { held: 3 });
  assert.equal(new Set((await units()).map((u) => String(u.holdId))).size, 3);
  await b.agrees(x.bid);
});

test("a hold is all or nothing: three requests for 3 bags with 3 in stock", async (t) => {
  if (h.skip(t)) return;
  await setup(3);
  assert.deepEqual(await tally(Array.from({ length: 3 }, () => hold({ requestId: newId(), units: 3 }))), { ok: 1, NOT_ENOUGH_UNITS: 2 });
  await b.agrees(x.bid);
});

test("two staff choose the same bag by hand: one gets it", async (t) => {
  if (h.skip(t)) return;
  await setup(4);
  const [u1, u2, u3] = (await units()).map((u) => u._id);
  assert.deepEqual(await tally([hold({ requestId: newId(), unitIds: [u1, u2] }), hold({ requestId: newId(), unitIds: [u2, u3] })]), { ok: 1, STOCK_CHANGED: 1 });
  assert.deepEqual(await b.states({ branchId: x.bid }), { held: 2, free: 2 }, "the loser holds none, not one");
  await b.agrees(x.bid);
});

test("one request can't have two holds, however it is tried", async (t) => {
  if (h.skip(t)) return;
  await setup(10);
  const requestId = newId();
  assert.deepEqual(await tally(Array.from({ length: 10 }, () => hold({ requestId, units: 2 }))), { ok: 1, ALREADY_HELD: 9 });
  assert.equal((await units({ state: "held" })).length, 2);

  // The database refuses it too, without the server's own check.
  const { Hold, Unit } = b.models();
  const copy = await Hold.findOne({ requestId }).lean();
  await assert.rejects(Hold.collection.insertOne({ ...copy, _id: newId() }), { code: 11000 });
  await assert.rejects(Unit.collection.updateOne({ state: "free" }, { $set: { state: "held" } }), { code: 121 }, "a held bag without a hold");
  await assert.rejects(Unit.collection.updateOne({ state: "held" }, { $set: { state: "free" } }), { code: 121 }, "a free bag with a hold");
  await b.agrees(x.bid);
});

test("the same tap sent 20 times holds once and answers the same", async (t) => {
  if (h.skip(t)) return;
  await setup(10);
  const requestId = newId();
  const key = b.key();
  const until = Date.now() + HOUR;
  const tap = (n = 2) => once({ actorId: x.user._id, key, action: "hold", input: { requestId, n } }, (s) => holds.hold(s, base({ requestId, units: n, until })));
  const r = await Promise.all(Array.from({ length: 20 }, () => tap()));
  assert.equal(new Set(r.map((y) => JSON.stringify(y.result))).size, 1);
  assert.equal(r.filter((y) => !y.replayed).length, 1);
  assert.equal((await units({ state: "held" })).length, 2);
  await assert.rejects(tap(5), { code: "IDEMPOTENCY_KEY_REUSED" });
  await b.agrees(x.bid);
});

test("only free bags of the exact blood that outlast the hold are taken, earliest expiry first", async (t) => {
  if (h.skip(t)) return;
  await setup(1, { expiresOn: h.day(20) });
  const { user, orgId, bid } = x;
  const early = await b.stock(user, orgId, bid, { units: 1, expiresOn: h.day(9) });
  await b.stock(user, orgId, bid, { units: 1, expiresOn: h.day(2) });
  await b.stock(user, orgId, bid, { units: 1 }, { cleared: false });
  const plasma = await b.stock(user, orgId, bid, { units: 1, component: "plasma" });
  const oNeg = await b.stock(user, orgId, bid, { units: 1, bloodGroup: "O-" });

  const until = Date.now() + 5 * 24 * HOUR;
  assert.equal(await holds.available(base(), { until }), 2);
  const r = await hold({ requestId: newId(), units: 1, until });
  assert.equal(String((await units({ _id: r.unitIds[0] }))[0].batchId), early, "not the one that expires during the hold");
  await assert.rejects(hold({ requestId: newId(), units: 2, until }), (e) => e.code === "NOT_ENOUGH_UNITS" && e.fields.available === 1);
  // Extra time counts as well.
  await assert.rejects(hold({ requestId: newId(), units: 1, until, closesAt: Date.now() + 25 * 24 * HOUR }), { code: "NOT_ENOUGH_UNITS" });

  const [p] = await units({ batchId: plasma });
  const [n] = await units({ batchId: oNeg });
  const [testing] = await units({ state: "testing" });
  await assert.rejects(hold({ requestId: newId(), unitIds: [p._id] }), { code: "WRONG_BLOOD" });
  await assert.rejects(hold({ requestId: newId(), unitIds: [n._id] }), { code: "WRONG_BLOOD" }, "the server never decides what is compatible");
  await assert.rejects(hold({ requestId: newId(), unitIds: [testing._id] }), { code: "STOCK_CHANGED" });
  const [soon] = await units({ state: "free", expiresAt: { $lt: new Date(until) } });
  await assert.rejects(hold({ requestId: newId(), unitIds: [soon._id], until }), { code: "EXPIRES_TOO_SOON" });
  await assert.rejects(hold({ requestId: newId(), units: 1, until: Date.now() - 1 }), { code: "INVALID" });
  const other = await b.secondBranch(x.org, x.branch);
  await assert.rejects(hold({ requestId: newId(), branchId: other._id, unitIds: [soon._id] }), { code: "INVALID" }, "another branch's bag");
  await b.agrees(bid);
});

test("a hold is let go once, even when 20 try, and its bags can be held again", async (t) => {
  if (h.skip(t)) return;
  await setup(2);
  const requestId = newId();
  await hold({ requestId, units: 2 });
  assert.deepEqual(await tally(Array.from({ length: 20 }, () => act("release", { requestId, reason: "cancelled" }))), { ok: 1, HOLD_ENDED: 19 });
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 2 });
  await hold({ requestId, units: 2 });
  assert.equal((await units())[0].seq, 4, "entered, cleared, held, freed, held");
  await b.agrees(x.bid);
});

test("handing over against cancelling: exactly one wins, 25 times", async (t) => {
  if (h.skip(t)) return;
  await setup(50);
  const wins = { issued: 0, released: 0 };
  for (let i = 0; i < 25; i += 1) {
    const requestId = newId();
    await hold({ requestId, units: 2 });
    const race = [act("issue", { requestId }), act("release", { requestId, reason: "cancelled" }), act("release", { requestId, reason: "too_late" })];
    if (i % 2) race.reverse();
    const done = (await Promise.allSettled(race)).filter((r) => r.status === "fulfilled").map((r) => r.value.state);
    assert.equal(done.length, 1);
    wins[done[0]] += 1;
  }
  const s = await b.states({ branchId: x.bid });
  assert.equal(s.issued || 0, wins.issued * 2);
  assert.equal(s.held || 0, 0);
  await b.agrees(x.bid);
});

test("a bag being held can't be discarded or moved at the same moment", async (t) => {
  if (h.skip(t)) return;
  await setup(12);
  for (const u of await units()) {
    const id = String(u._id);
    const [held, gone] = await Promise.allSettled([hold({ requestId: newId(), unitIds: [id] }), b.post(x.user, x.orgId, `/batches/${x.batchId}/discard`, { unitIds: [id], reason: "damaged" })]);
    assert.notEqual(held.status === "fulfilled", gone.value.status === 200, "one of the two");
    if (gone.value.status !== 200) assert.ok(["BAG_HELD", "STOCK_CHANGED"].includes(gone.value.body.code), gone.value.body.code);
  }
  await b.agrees(x.bid);
});

test("handing over some of the bags needs a reason and returns the rest", async (t) => {
  if (h.skip(t)) return;
  await setup(3);
  const requestId = newId();
  const { unitIds } = await hold({ requestId, units: 3 });
  await assert.rejects(act("issue", { requestId, unitIds: unitIds.slice(0, 2) }), (e) => !!e.fields.notGivenReason);
  await assert.rejects(act("issue", { requestId, unitIds: [] }), { code: "INVALID" });
  await assert.rejects(act("issue", { requestId, unitIds: [String(newId())] }), { code: "NOT_IN_HOLD" });
  const r = await act("issue", { requestId, unitIds: unitIds.slice(0, 2), notGivenReason: "Only two needed" });
  assert.deepEqual([r.state, r.issuedUnits, r.returned], ["issued", 2, 1]);
  assert.deepEqual(await b.states({ branchId: x.bid }), { issued: 2, free: 1 });
  await assert.rejects(act("issue", { requestId }), { code: "HOLD_ENDED" });
  await b.agrees(x.bid);
});

test("a damaged bag in a hold is swapped or taken out in one step", async (t) => {
  if (h.skip(t)) return;
  await setup(3);
  const requestId = newId();
  const { unitIds: [first, second] } = await hold({ requestId, units: 2 });
  await assert.rejects(act("change", { requestId, removeUnitIds: [first], removeTo: "discarded", addUnits: 1 }), (e) => !!e.fields.reason);
  let r = await act("change", { requestId, removeUnitIds: [first], removeTo: "discarded", reason: "damaged", addUnits: 1 });
  assert.deepEqual([r.units, r.removed, r.added], [2, 1, 1]);
  assert.deepEqual(await b.states({ branchId: x.bid }), { discarded: 1, held: 2 });

  // A bag put back isn't picked as its own replacement.
  await assert.rejects(act("change", { requestId, removeUnitIds: [second], addUnits: 1 }), { code: "NOT_ENOUGH_UNITS" });
  r = await act("change", { requestId, removeUnitIds: [second], removeTo: "testing" });
  assert.equal(r.units, 1);
  const [last] = await units({ state: "held" });
  await assert.rejects(act("change", { requestId, removeUnitIds: [last._id] }), { code: "HOLD_EMPTY" });
  await assert.rejects(act("change", { requestId }), { code: "INVALID" });
  await b.agrees(x.bid);
});

test("more time is refused past a bag's expiry, and after the end nothing can be handed over", async (t) => {
  if (h.skip(t)) return;
  await setup(1, { expiresOn: h.day(2) });
  const requestId = newId();
  const start = Date.now();
  await hold({ requestId, units: 1, until: start + HOUR, closesAt: start + 2 * HOUR });
  await assert.rejects(act("extend", { requestId, until: start + 72 * HOUR }), { code: "EXPIRES_TOO_SOON" });
  const r = await act("extend", { requestId, until: start + 3 * HOUR });
  assert.equal(+r.closesAt, start + 3 * HOUR);
  assert.equal((await act("extend", { requestId, until: start + 3 * HOUR, now: start + 2.5 * HOUR })).state, "active");
  for (const name of ["issue", "extend", "change"]) {
    await assert.rejects(act(name, { requestId, until: start + 9 * HOUR, addUnits: 1, now: start + 3 * HOUR }), { code: "HOLD_ENDED" }, name);
  }
  assert.equal((await act("release", { requestId, reason: "not_collected", now: start + 3 * HOUR })).returned, 1);
  await b.agrees(x.bid);
});

test("a bag that expired while it was held never returns to free stock", async (t) => {
  if (h.skip(t)) return;
  await setup(1, { expiresOn: h.day(2) });
  const requestId = newId();
  await hold({ requestId, units: 1 });
  const r = await act("release", { requestId, reason: "not_collected", now: Date.now() + 4 * 24 * HOUR });
  assert.deepEqual([r.returned, r.expired], [0, 1]);
  assert.deepEqual(await b.states({ branchId: x.bid }), { expired: 1 });
  await b.agrees(x.bid);
});

test("another bank can't act on this bank's hold", async (t) => {
  if (h.skip(t)) return;
  await setup(1);
  const requestId = newId();
  await hold({ requestId, units: 1 });
  for (const name of ["issue", "release", "extend", "change"]) {
    await assert.rejects(act(name, { requestId, organizationId: newId(), addUnits: 1 }), { code: "HOLD_ENDED" });
  }
});

test("a failure at any point of an action saves nothing at all", async (t) => {
  if (h.skip(t)) return;
  await setup(4);
  const M = b.models();
  const held = newId();
  await hold({ requestId: held, units: 1 });
  const flows = {
    hold: (key) => once({ actorId: x.user._id, key, action: "hold", input: {} }, (s) => holds.hold(s, base({ requestId: newId(), units: 2 }))),
    swap: () => act("change", { requestId: held, removeUnitIds: [], addUnits: 1 }),
    release: () => act("release", { requestId: held, reason: "cancelled" }),
    issue: () => act("issue", { requestId: held }),
    receive: (key) => require("../services/bloodBank/stock").receive(x.user, x.orgId, b.bags(x.bid), { key }),
    transfer: (key) => require("../services/bloodBank/stock").transfer(x.user, x.orgId, x.batchId, { units: 1, toBranchId: String(other._id) }, { key }),
  };
  const other = await b.secondBranch(x.org, x.branch);
  const points = [[M.Unit, "updateMany"], [M.Unit, "insertMany"], [M.Ledger, "insertMany"], [M.Operation, "create"], [M.Hold, "findOneAndUpdate"], [M.Key, "updateOne"], [M.Batch, "create"]];
  const before = await everything();
  const start = await Promise.all(Object.values(M).map(async (Model) => [Model.collection, await Model.collection.find().toArray()]));
  const restore = async () => {
    for (const [collection, docs] of start) {
      await collection.deleteMany({});
      if (docs.length) await collection.insertMany(docs);
    }
  };
  let hits = 0;
  for (const [name, flow] of Object.entries(flows)) {
    for (const [Model, method] of points) {
      for (const when of ["before", "after"]) {
        const real = Model[method];
        let hit = false;
        Model[method] = function (...args) {
          hit = true;
          if (when === "before") throw new Error("power cut");
          const q = real.apply(this, args);
          const boom = () => { throw new Error("power cut"); };
          // Queries are awaited by the caller, some after .lean().
          return q.lean ? { lean: () => q.lean().exec().then(boom), then: (a, c) => q.exec().then(boom).then(a, c) } : Promise.resolve(q).then(boom);
        };
        const err = await flow(b.key()).then(() => null, (e) => e);
        Model[method] = real;
        if (!hit) {
          // This action doesn't use that step, so it went through: put the start back.
          assert.equal(err, null, `${name}: ${err && err.message}`);
          await restore();
          continue;
        }
        hits += 1;
        assert.equal(err && err.message, "power cut", `${name}: ${method} ${when}`);
        await same(everything, before);
      }
    }
  }
  assert.ok(hits >= 30, `${hits} points tried`);
});

test("the database's reply is lost while saving: the action is done once", async (t) => {
  if (h.skip(t)) return;
  await setup(5);
  const admin = mongoose.connection.getClient().db("admin");
  const failOnce = (data) => admin.command({ configureFailPoint: "failCommand", mode: { times: 1 }, data });
  // Saved, but the server hears an error and asks again.
  await failOnce({ failCommands: ["commitTransaction"], writeConcernError: { code: 91, errmsg: "Replication is being shut down", errorLabels: ["RetryableWriteError"] } });
  const requestId = newId();
  await hold({ requestId, units: 2 });
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 3, held: 2 });
  // The connection drops in the middle.
  await failOnce({ failCommands: ["update"], closeConnection: true });
  await act("release", { requestId, reason: "cancelled" });
  await failOnce({ failCommands: ["commitTransaction"], closeConnection: true });
  await hold({ requestId: newId(), units: 1 });
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 4, held: 1 });
  await b.agrees(x.bid);
});

test("when others keep changing the stock the person is asked to try again, and nothing is saved", async (t) => {
  if (h.skip(t)) return;
  await setup(1);
  const before = await everything();
  const clash = () => { const e = new mongoose.mongo.MongoServerError({ message: "WriteConflict", code: 112 }); e.addErrorLabel("TransientTransactionError"); return e; };
  await assert.rejects(run(async (s) => { await holds.hold(s, base({ requestId: newId(), units: 1 })); throw clash(); }, { patienceMs: 300 }), { status: 503, code: "BUSY" });
  await same(everything, before);
});

test("history can't be edited or removed, and a bag can't skip a step", async (t) => {
  if (h.skip(t)) return;
  await setup(1);
  const { Ledger } = b.models();
  await assert.rejects(Ledger.updateOne({}, { $set: { to: "free" } }), /only be added/);
  await assert.rejects(Ledger.deleteMany({}), /only be added/);
  await assert.rejects(Ledger.findOneAndUpdate({}, { $set: { to: "free" } }), /only be added/);
  const doc = await Ledger.findOne();
  doc.note = "changed";
  await assert.rejects(doc.save(), /only be added/);
  await assert.rejects(doc.deleteOne(), /only be added/);

  const { open } = require("../services/bloodBank/action");
  const [u] = await units();
  const line = { type: "issued", organizationId: x.org._id, branchId: x.bid, actor: x.user };
  await assert.rejects(run((s) => open(s, line).move([u], "issued")), /can't become issued/);
  assert.throws(() => open(null, line), /need a transaction/);
  await b.agrees(x.bid);
});

test("300 mixed holds, swaps, hand-overs, cancellations and discards by 12 staff leave no difference", async (t) => {
  if (h.skip(t)) return;
  await setup(60);
  const open = [];
  let unexpected = 0;
  const quiet = async (p) => {
    try { return await p; } catch (e) { if (!e.status) { unexpected += 1; console.error(e); } return null; }
  };
  await Promise.all(Array.from({ length: 12 }, async (_, w) => {
    for (let i = 0; i < 25; i += 1) {
      const step = (w * 7 + i * 3) % 10;
      const requestId = open.length && step > 4 ? open[(w * 31 + i * 17) % open.length] : null;
      if (!requestId) {
        const id = newId();
        if (await quiet(hold({ requestId: id, units: 1 + ((w + i) % 4) }))) open.push(id);
      } else if (step === 5) await quiet(act("issue", { requestId }));
      else if (step === 6) await quiet(act("change", { requestId, addUnits: 1 }));
      else if (step === 7) await b.post(x.user, x.orgId, `/batches/${x.batchId}/discard`, { units: 1, reason: "temperature" });
      else await quiet(act("release", { requestId, reason: "cancelled" }));
    }
  }));
  assert.equal(unexpected, 0);
  const s = await b.states({ branchId: x.bid });
  assert.equal(Object.values(s).reduce((a, n) => a + n, 0), 60, JSON.stringify(s));
  const active = await b.models().Hold.find({ state: "active", branchId: x.bid }).lean();
  assert.equal(active.reduce((a, y) => a + y.units, 0), s.held || 0);
  await b.agrees(x.bid);
});
