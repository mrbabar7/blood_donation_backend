// The Blood Bank stock on a real MongoDB replica set, through the real routes: entering
// bags, clearing, discarding, moving between branches, expiry, who may do what, repeated
// taps, and the daily check.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bloodstock" });
const b = require("./helpers/bloodBank")(h);

const bank = async () => {
  const x = await h.approvedOrg(await h.makeAdmin());
  return { ...x, bid: String(x.branch._id) };
};

test("bags are entered in testing, cleared, and counted from the bags themselves", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, bid } = await bank();
  let r = await b.post(user, orgId, "/batches", b.bags(bid, { units: 4, reference: "DON-1", bagNumbers: ["a 1", "A2", "A3", "A4"] }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.batch.id;
  assert.equal(r.body.batch.counts.testing, 4);
  assert.equal(r.body.batch.counts.free, 0, "nothing can be held before it is cleared");

  r = await b.post(user, orgId, `/batches/${id}/clear`, { units: 3 });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.batch.counts.testing, r.body.batch.counts.free, r.body.changed], [1, 3, 3]);

  r = await b.get(user, orgId, `/batches/${id}`);
  assert.deepEqual(r.body.units.map((u) => [u.number, u.bagNumber, u.state]), [[1, "A1", "free"], [2, "A2", "free"], [3, "A3", "free"], [4, "A4", "testing"]]);

  // Cleared by mistake: one goes back.
  r = await b.post(user, orgId, `/batches/${id}/back-to-testing`, { unitIds: [r.body.units[0].id] });
  assert.equal(r.body.batch.counts.free, 2);

  r = await b.get(user, orgId);
  const branch = r.body.branches[0];
  assert.deepEqual(branch.totals, { free: 2, held: 0, testing: 2, expiringSoon: 0 });
  assert.equal(branch.stock.length, 40, "every group and component is listed");
  assert.equal(branch.stock.find((s) => s.bloodGroup === "O+" && s.component === "red_cells").free, 2);

  r = await b.get(user, orgId, `/history?branchId=${bid}`);
  assert.deepEqual(r.body.items.map((x) => [x.type, x.units]), [["back_to_testing", 1], ["cleared", 3], ["received", 4]]);
  assert.equal(r.body.items[0].by, user.name);
  const more = await b.get(user, orgId, `/history?branchId=${bid}&limit=1&before=${r.body.items[0].id}`);
  assert.deepEqual([more.body.items[0].type, more.body.hasMore], ["cleared", true]);
  await b.agrees(bid);
});

test("wrong details are refused, and an unusually long expiry needs a second look", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, bid } = await bank();
  const refused = async (over, field) => {
    const r = await b.post(user, orgId, "/batches", b.bags(bid, over));
    assert.equal(r.status, 400, JSON.stringify([over, r.body]));
    assert.ok(r.body.errors[field], `${field}: ${JSON.stringify(r.body.errors)}`);
  };
  await refused({ bloodGroup: "Z" }, "bloodGroup");
  await refused({ component: "milk" }, "component");
  await refused({ units: 0 }, "units");
  await refused({ units: 201 }, "units");
  await refused({ units: 1.5 }, "units");
  await refused({ collectedOn: h.day(1) }, "collectedOn");
  await refused({ expiresOn: h.day(0) }, "expiresOn"); // a date only: gone when that date starts
  await refused({ expiresOn: h.day(-5) }, "expiresOn");
  await refused({ expiresTime: "25:00" }, "expiresTime");
  await refused({ units: 2, bagNumbers: ["A"] }, "bagNumbers");
  await refused({ units: 2, bagNumbers: ["A", "a"] }, "bagNumbers");
  await refused({ units: 1, bagNumbers: ["<b>"] }, "bagNumbers");
  await refused({ source: "transfer_in" }, "source");
  await refused({ branchId: undefined }, "branchId");

  const long = { component: "platelets", expiresOn: h.day(30) };
  let r = await b.post(user, orgId, "/batches", b.bags(bid, long));
  assert.deepEqual([r.status, r.body.code], [409, "CHECK_DATES"]);
  r = await b.post(user, orgId, "/batches", b.bags(bid, { ...long, confirmDates: true }));
  assert.equal(r.status, 201, "the bag label decides, not the app");
  assert.equal(await b.models().Batch.countDocuments({ branchId: bid }), 1, "refused entries saved nothing");
});

test("the same tap sent many times enters the bags once, and a key can't be reused for something else", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, bid } = await bank();
  const key = b.key();
  const all = await Promise.all(Array.from({ length: 15 }, () => b.post(user, orgId, "/batches", b.bags(bid), key)));
  assert.deepEqual([...new Set(all.map((r) => r.status))], [201]);
  assert.equal(new Set(all.map((r) => r.body.batch.id)).size, 1, "everyone gets the first answer");
  assert.equal(all.filter((r) => r.headers.get("idempotent-replay") === "true").length, 14);
  const id = all[0].body.batch.id;
  assert.equal(await b.models().Unit.countDocuments({ branchId: bid }), 5);
  assert.equal(await h.M.Activity.countDocuments({ organizationId: orgId, type: "blood_received" }), 1, "one line in the activity");

  let r = await b.post(user, orgId, "/batches", b.bags(bid, { units: 6 }), key);
  assert.deepEqual([r.status, r.body.code], [422, "IDEMPOTENCY_KEY_REUSED"]);
  r = await b.post(user, orgId, `/batches/${id}/clear`, { units: 5 }, key);
  assert.deepEqual([r.status, r.body.code], [422, "IDEMPOTENCY_KEY_REUSED"]);
  r = await b.post(user, orgId, "/batches", b.bags(bid), null);
  assert.deepEqual([r.status, r.body.code], [400, "IDEMPOTENCY_KEY_REQUIRED"]);

  // A refused action isn't remembered: the same key works once the reason is gone.
  const second = b.key();
  r = await b.post(user, orgId, `/batches/${id}/back-to-testing`, { units: 1 }, second);
  assert.equal(r.body.code, "NOT_ENOUGH_UNITS");
  await b.post(user, orgId, `/batches/${id}/clear`, { units: 5 });
  r = await b.post(user, orgId, `/batches/${id}/back-to-testing`, { units: 1 }, second);
  assert.equal(r.status, 200);

  // Another person's identical key is their own.
  const other = await b.member(orgId, "manager");
  assert.equal((await b.post(other, orgId, "/batches", b.bags(bid), key)).status, 201);
  await b.agrees(bid);
});

test("two people taking the last bags of a batch: one succeeds, the other is told", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, bid } = await bank();
  const id = await b.stock(user, orgId, bid, { units: 3 });
  const units = (await b.get(user, orgId, `/batches/${id}`)).body.units.map((u) => u.id);
  const r = await Promise.all(Array.from({ length: 8 }, () => b.post(user, orgId, `/batches/${id}/discard`, { unitIds: units, reason: "damaged" })));
  assert.deepEqual(r.map((x) => x.status).sort(), [200, 409, 409, 409, 409, 409, 409, 409]);
  assert.ok(r.filter((x) => x.status === 409).every((x) => x.body.code === "STOCK_CHANGED"));
  assert.deepEqual(await b.states({ branchId: bid }), { discarded: 3 });
  await b.agrees(bid);
});

test("discarding needs a reason, and never touches bags of another batch", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, bid } = await bank();
  const id = await b.stock(user, orgId, bid);
  const otherId = await b.stock(user, orgId, bid);
  const foreign = (await b.get(user, orgId, `/batches/${otherId}`)).body.units[0].id;
  assert.ok((await b.post(user, orgId, `/batches/${id}/discard`, { units: 1 })).body.errors.reason);
  assert.ok((await b.post(user, orgId, `/batches/${id}/discard`, { units: 1, reason: "expired" })).body.errors.reason);
  assert.ok((await b.post(user, orgId, `/batches/${id}/discard`, { units: 1, reason: "other" })).body.errors.note);
  assert.ok((await b.post(user, orgId, `/batches/${id}/discard`, { unitIds: [foreign], reason: "damaged" })).body.errors.unitIds);
  assert.ok((await b.post(user, orgId, `/batches/${id}/discard`, { unitIds: [], reason: "damaged" })).body.errors.unitIds);
  assert.equal((await b.post(user, orgId, `/batches/${id}/discard`, { units: 6, reason: "damaged" })).body.code, "NOT_ENOUGH_UNITS");
  const r = await b.post(user, orgId, `/batches/${id}/discard`, { units: 2, reason: "other", note: "Dropped" });
  assert.deepEqual([r.body.batch.counts.free, r.body.batch.counts.discarded], [3, 2]);
  await b.agrees(bid);
});

test("a bag number is unique in the bank, but one donation can give two components", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, bid } = await bank();
  const one = { units: 1, bagNumbers: ["G-100"] };
  const both = await Promise.all([1, 2].map(() => b.post(user, orgId, "/batches", b.bags(bid, one))));
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409], "entered by two people at once");
  assert.equal(both.find((r) => r.status === 409).body.code, "DUPLICATE_BAG");
  assert.equal((await b.post(user, orgId, "/batches", b.bags(bid, { ...one, component: "plasma" }))).status, 201);
  // Entered by mistake: the number can be entered again. Discarded for another reason: it can't.
  const id = both.find((r) => r.status === 201).body.batch.id;
  await b.post(user, orgId, `/batches/${id}/discard`, { units: 1, reason: "entry_mistake" });
  const again = await b.post(user, orgId, "/batches", b.bags(bid, one));
  assert.equal(again.status, 201);
  await b.post(user, orgId, `/batches/${again.body.batch.id}/discard`, { units: 1, reason: "recalled" });
  assert.equal((await b.post(user, orgId, "/batches", b.bags(bid, one))).body.code, "DUPLICATE_BAG");
  // Another bank may use the same number.
  const other = await bank();
  assert.equal((await b.post(other.user, other.orgId, "/batches", b.bags(other.bid, one))).status, 201);
  await b.agrees(bid);
});

test("moving bags to another branch keeps their number, state and full history", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, org, branch, bid } = await bank();
  const to = await b.secondBranch(org, branch);
  const id = await b.stock(user, orgId, bid, { units: 3, bagNumbers: ["T1", "T2", "T3"] }, { cleared: false });
  await b.post(user, orgId, `/batches/${id}/clear`, { units: 2 });
  assert.ok((await b.post(user, orgId, `/batches/${id}/transfer`, { units: 1, toBranchId: bid })).body.errors.toBranchId);

  const units = (await b.get(user, orgId, `/batches/${id}`)).body.units;
  let r = await b.post(user, orgId, `/batches/${id}/transfer`, { unitIds: [units[1].id, units[2].id], toBranchId: String(to._id) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.batch.counts.transferred, r.body.batch.counts.free], [2, 1]);
  assert.deepEqual([r.body.arrived.counts.free, r.body.arrived.counts.testing, r.body.arrived.branchId], [1, 1, String(to._id)], "an uncleared bag stays uncleared");

  const there = (await b.get(user, orgId, `/batches/${r.body.arrived.id}`)).body.units;
  assert.deepEqual(there.map((u) => u.bagNumber).sort(), ["T2", "T3"]);
  r = await b.get(user, orgId, `/units/${there.find((u) => u.bagNumber === "T2").id}`);
  assert.deepEqual(r.body.history.map((x) => x.to), ["testing", "free", "transferred", "free"], "traced back to the first branch");

  assert.deepEqual((await b.get(user, orgId, `/history?branchId=${to._id}`)).body.items.map((x) => [x.type, x.otherBranchId]), [["transfer_in", bid]]);
  await b.agrees(bid);
  await b.agrees(to._id);

  const closed = await b.secondBranch(org, branch, { status: "closed" });
  assert.equal((await b.post(user, orgId, `/batches/${id}/transfer`, { units: 1, toBranchId: String(closed._id) })).body.code, "BRANCH_NOT_ACTIVE");
});

test("expired bags leave the usable stock at that moment, and the daily job only tidies up", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, bid } = await bank();
  const stock = require("../services/bloodBank/stock");
  const id = await b.stock(user, orgId, bid, { units: 2, expiresOn: h.day(2) });
  const timed = await b.stock(user, orgId, bid, { units: 1, expiresOn: h.day(2), expiresTime: "18:30" });
  const { expiryMoment } = require("../services/bloodBank/rules");
  const midnight = expiryMoment(h.day(2)).getTime();
  const free = async (now) => (await stock.overview(user, orgId, { now })).branches[0].totals.free;
  assert.equal(await free(midnight - 1), 3);
  assert.equal(await free(midnight), 1, "no job has run yet");
  assert.equal(await free(expiryMoment(h.day(2), "18:30").getTime()), 0);
  assert.equal((await stock.overview(user, orgId)).branches[0].totals.expiringSoon, 3);
  await assert.rejects(stock.backToTesting(user, orgId, id, { units: 1 }, { key: b.key(), now: midnight }), { code: "NOT_ENOUGH_UNITS" });
  const listed = async (now, more = {}) => (await stock.batches(user, orgId, { branchId: bid, now, ...more })).items.map((x) => x.id);
  assert.deepEqual(await listed(midnight), [timed, id], "what just expired comes last, to be taken away");
  assert.deepEqual(await listed(midnight + 8 * 86400000), [], "and is left out after a week");
  assert.deepEqual(await listed(midnight, { show: "expiring" }), [timed]);
  assert.equal((await stock.batches(user, orgId, { branchId: bid, now: midnight, show: "all" })).items.length, 2);

  // Two servers run the job together.
  const done = await Promise.all([stock.expireDue({ now: midnight, size: 1 }), stock.expireDue({ now: midnight, size: 1 })]);
  assert.equal(done[0] + done[1], 2);
  assert.deepEqual(await b.states({ branchId: bid }), { expired: 2, free: 1 });
  assert.equal(await stock.expireDue({ now: midnight }), 0);
  assert.equal((await stock.history(user, orgId, { branchId: bid })).items[0].byStaff, false);
  assert.ok(timed);
  await b.agrees(bid);
});

test("batches are found by their reference or a bag number, at that branch only", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, org, branch, bid } = await bank();
  const second = await b.secondBranch(org, branch);
  const red = await b.stock(user, orgId, bid, { units: 1, reference: "RC-118 (a)" });
  const far = await b.stock(user, orgId, bid, { units: 2, expiresOn: h.day(30), bagNumbers: ["W100", "W101"] });
  await b.stock(user, orgId, second._id, { units: 1, reference: "RC-118 (a)" });
  const find = async (q, more = "") => (await b.get(user, orgId, `/batches?branchId=${bid}&q=${encodeURIComponent(q)}${more}`)).body.items.map((x) => x.id);
  assert.deepEqual(await find("rc-118 (A)"), [red]);
  assert.deepEqual(await find("w101"), [far]);
  assert.deepEqual(await find("w10", "&bloodGroup=AB-"), []);
  assert.deepEqual(await find(".*"), []);
  assert.equal((await b.get(user, orgId, `/batches?branchId=${bid}&q[$ne]=1`)).status, 200);
});

test("each role does only its own part, at its own branch, in its own bank", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, org, branch, bid } = await bank();
  const second = await b.secondBranch(org, branch);
  const id = await b.stock(user, orgId, bid);
  const officer = await b.member(orgId, "inventory_officer");
  const desk = await b.member(orgId, "front_desk");
  const local = await b.member(orgId, "manager", [second._id]);
  const stranger = await h.makeUser();
  const outsider = await bank();

  assert.equal((await b.post(officer, orgId, "/batches", b.bags(bid))).status, 201);
  assert.equal((await b.get(desk, orgId)).body.canUpdate, false);
  for (const [path, body] of [["/batches", b.bags(bid)], [`/batches/${id}/clear`, { units: 1 }], [`/batches/${id}/back-to-testing`, { units: 1 }], [`/batches/${id}/discard`, { units: 1 }], [`/batches/${id}/transfer`, { units: 1, toBranchId: String(second._id) }]]) {
    assert.equal((await b.post(desk, orgId, path, body)).status, 403, `front desk ${path}`);
    assert.equal((await b.post(local, orgId, path, body)).status, 403, `other branch ${path}`);
    assert.equal((await b.post(stranger, orgId, path, body)).status, 404, `stranger ${path}`);
    assert.equal((await b.post(null, orgId, path, body)).status, 401, `signed out ${path}`);
  }
  // A manager of one branch sees only that one.
  assert.deepEqual((await b.get(local, orgId)).body.branches.map((x) => x.id), [String(second._id)]);
  assert.equal((await b.get(local, orgId, `/batches?branchId=${bid}`)).status, 403);
  assert.equal((await b.get(local, orgId, `/batches/${id}`)).status, 403);
  assert.equal((await b.get(local, orgId, `/history?branchId=${bid}`)).status, 403);
  const unit = (await b.get(user, orgId, `/batches/${id}`)).body.units[0].id;
  assert.equal((await b.get(local, orgId, `/units/${unit}`)).status, 403);
  // Another bank can't reach this batch, bag or branch through its own workspace.
  assert.equal((await b.get(outsider.user, outsider.orgId, `/batches/${id}`)).status, 404);
  assert.equal((await b.get(outsider.user, outsider.orgId, `/units/${unit}`)).status, 404);
  assert.equal((await b.post(outsider.user, outsider.orgId, "/batches", b.bags(bid))).status, 404);
  assert.equal((await b.post(outsider.user, outsider.orgId, `/batches/${id}/discard`, { units: 1, reason: "damaged" })).status, 404);
  assert.equal((await b.get(user, orgId, "/batches/not-an-id")).status, 404);

  // Removed: access ends with the next action. Suspended: looking only.
  await h.M.Membership.updateOne({ userId: officer._id }, { $set: { status: "revoked" } });
  assert.equal((await b.get(officer, orgId)).status, 404);
  await h.M.Organization.updateOne({ _id: orgId }, { $set: { status: "suspended", suspension: { reason: "x", code: "admin", at: new Date(), by: null } } });
  assert.equal((await b.post(user, orgId, "/batches", b.bags(bid))).status, 423);
  assert.equal((await b.get(user, orgId)).body.canUpdate, false);
  await b.agrees(bid);
});

test("a hospital or ambulance service has no blood stock", async (t) => {
  if (h.skip(t)) return;
  const x = await bank();
  await h.M.Organization.updateOne({ _id: x.orgId }, { $set: { type: "hospital" } });
  assert.equal((await b.get(x.user, x.orgId)).status, 404);
});

test("the daily check finds every kind of difference, tells the managers once, and repairs nothing", async (t) => {
  if (h.skip(t)) return;
  const reconcile = require("../services/bloodBank/reconcile");
  const holds = require("../services/bloodBank/holds");
  const { run } = require("../services/bloodBank/transaction");
  const { Unit, Ledger, Batch, Hold, Check } = b.models();
  const { user, orgId, org, branch, bid } = await bank();
  const second = await b.secondBranch(org, branch);
  const elsewhere = await b.member(orgId, "manager", [second._id]);
  const told = [];
  reconcile.setNotifier(async (n) => told.push(n));
  const mongoose = require("mongoose");
  const fresh = async () => {
    const id = await b.stock(user, orgId, bid, { units: 3 });
    const requestId = new mongoose.Types.ObjectId();
    const ids = (await Unit.find({ batchId: id }).lean()).map((u) => u._id);
    await run((s) => holds.hold(s, { requestId, organizationId: org._id, branchId: branch._id, bloodGroup: "O+", component: "red_cells", unitIds: [ids[0]], until: Date.now() + 3600e3, actor: user }));
    return { id, ids, requestId };
  };
  const raw = (M) => M.collection; // straight to the database, past every rule of the server
  const kinds = async (options) => [...new Set((await reconcile.checkBranch(bid, options)).problems.map((p) => p.kind))].filter((k) => k !== "hold_without_request").sort(); // these holds are made without a request
  const cases = {
    state_differs: async (x) => raw(Unit).updateOne({ _id: x.ids[1] }, { $set: { state: "issued" } }),
    history_incomplete: async (x) => raw(Ledger).deleteOne({ unitId: x.ids[1], seq: 1 }),
    history_broken: async (x) => raw(Ledger).updateOne({ unitId: x.ids[1], seq: 0 }, { $set: { to: "free" } }),
    bags_missing_from_batch: async (x) => raw(Unit).deleteOne({ _id: x.ids[1] }),
    bag_differs_from_batch: async (x) => raw(Unit).updateOne({ _id: x.ids[1] }, { $set: { bloodGroup: "A+" } }),
    batch_missing: async (x) => raw(Batch).deleteOne({ _id: new mongoose.Types.ObjectId(x.id) }),
    held_without_hold: async (x) => raw(Hold).updateOne({ requestId: x.requestId }, { $set: { state: "released" } }),
    hold_count_differs: async (x) => raw(Hold).updateOne({ requestId: x.requestId }, { $set: { units: 2 } }),
    action_incomplete: async (x) => raw(Ledger).deleteOne({ unitId: x.ids[1], seq: 0 }),
  };
  for (const [kind, damage] of Object.entries(cases)) {
    for (const M of Object.values(b.models())) await raw(M).deleteMany({});
    const x = await fresh();
    assert.deepEqual(await kinds({ chunk: 2 }), [], `clean before ${kind}`);
    await damage(x);
    assert.ok((await kinds({ chunk: 2 })).includes(kind), kind);
  }
  for (const M of Object.values(b.models())) await raw(M).deleteMany({});
  const x = await fresh();
  assert.deepEqual(await kinds({ now: Date.now() + 3 * 3600e3 }), ["hold_overdue"]);

  await cases.state_differs(x);
  const before = JSON.stringify(await Unit.find({ branchId: bid }).sort({ _id: 1 }).lean());
  const runs = await Promise.all([reconcile.runDaily(), reconcile.runDaily()]);
  assert.equal(runs[0].branches + runs[1].branches, 1, "two servers, one check");
  assert.equal((await reconcile.runDaily()).branches, 0, "once a day");
  assert.deepEqual(told.map((n) => String(n.userId)), [String(user._id)], "the owner is told, not the manager of another branch");
  assert.ok(!told.some((n) => String(n.userId) === String(elsewhere._id)));
  assert.equal(JSON.stringify(await Unit.find({ branchId: bid }).sort({ _id: 1 }).lean()), before, "nothing was corrected");
  const saved = await Check.findOne({ branchId: bid }).lean();
  assert.deepEqual([saved.problems.some((p) => p.kind === "state_differs"), saved.units], [true, 3]);
  assert.ok((await b.get(user, orgId)).body.branches[0].lastCheck.problems > 0);
});
