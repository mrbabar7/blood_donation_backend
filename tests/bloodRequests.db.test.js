// Asking a blood bank for blood on a real MongoDB replica set, through the real routes:
// every step, who may take it, what each side sees, deadlines, races and failures.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bloodrequests", replicaSet: true });
const b = require("./helpers/bloodBank")(h);

const MIN = 60e3;
const HOUR = 60 * MIN;
const svc = () => require("../services/bloodBank/requests");
const Request = () => require("../models/bloodBankRequestModel");
let x;

/** A bank with cleared O+ red cells, a front desk person, and someone who needs blood. */
async function setup(units = 6) {
  const o = await h.approvedOrg(await h.makeAdmin());
  x = { ...o, bid: String(o.branch._id) };
  x.batchId = units ? await b.stock(o.user, o.orgId, x.bid, { units }) : null;
  x.desk = await b.member(o.orgId, "front_desk");
  x.person = await h.makeUser();
  return x;
}
const ask = (over = {}) => ({ branchId: x.bid, bloodGroup: "O+", component: "red_cells", units: 2, urgency: "urgent", contactName: "Bilal", contactPhone: "0300 1234567", hospital: "Mayo", consent: true, ...over });
const post = (who, url, body = {}, key = b.key()) => h.call(who, "POST", url, body, { "idempotency-key": key });
const S = (id = "", rest = "") => `/organizations/workspace/${x.orgId}/blood-requests${id ? `/${id}` : ""}${rest}`;
const staff = (id, step, body, who = x.desk) => post(who, S(id, `/${step}`), body);
const mine = async (id, who = x.person) => (await h.call(who, "GET", `/blood-requests/${id}`)).body.request;
const stored = (id) => Request().findById(id).lean();
const ok = (r, status = 200) => {
  assert.equal(r.status, status, JSON.stringify(r.body));
  return r.body.request;
};
const send = async (over, who = x.person) => ok(await post(who, "/blood-requests", ask(over)), 201).id;
const held = async (over = {}, body = {}) => {
  const id = await send(over);
  ok(await staff(id, "hold", body));
  return id;
};
const ready = async (over) => {
  const id = await held(over);
  ok(await staff(id, "ready"));
  return id;
};
const tally = (rs) => rs.reduce((a, r) => { const k = r.status === 200 ? "ok" : r.body.code; a[k] = (a[k] || 0) + 1; return a; }, {});

test("from Sent to Collected: the stock follows and each side sees its own part", async (t) => {
  if (h.skip(t)) return;
  await setup(3);
  const id = await send();
  let r = await mine(id);
  assert.deepEqual([r.status, r.stage, r.openedAt, r.holdUntil, r.code], ["sent", "request", null, null, ""]);
  assert.match(r.number, /^BB-[2-9A-Z]{6}$/);
  assert.equal(r.place.phone, x.branch.phone);
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 3 }, "nothing is set aside yet");

  ok(await staff(id, "open"));
  assert.equal((await mine(id)).status, "checking");
  assert.equal((await h.call(x.desk, "GET", S(id, "/bags"))).body.bags.length, 3);
  let s = ok(await staff(id, "hold"));
  assert.deepEqual([s.status, s.stage, s.heldUnits, s.actions.includes("handover")], ["held", "reservation", 2, false]);
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 1, held: 2 });
  r = await mine(id);
  assert.match(r.code, /^\d{4}$/);
  assert.ok(Math.abs(new Date(r.holdUntil) - Date.now() - 6 * HOUR) < 10e3);

  assert.equal((await staff(id, "handover", { code: r.code })).body.code, "ALREADY_CHANGED", "not before the bank's checks are done");
  ok(await staff(id, "ready"));
  const got = await h.call(x.desk, "GET", S(id));
  assert.equal(got.body.bags.length, 2);
  assert.ok(!JSON.stringify(got.body).includes(`"${r.code}"`), "staff never see the code");
  const wrong = r.code === "0000" ? "0001" : "0000";
  assert.equal((await staff(id, "handover", { code: wrong })).body.code, "WRONG_CODE");
  assert.ok((await staff(id, "handover", {})).body.errors.code);
  s = ok(await staff(id, "handover", { code: r.code }));
  assert.deepEqual([s.status, s.collectedUnits, s.collectedBy, s.actions], ["collected", 2, "code", []]);
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 1, issued: 2 }, "the front desk needs no stock permission for this");

  r = await mine(id);
  assert.deepEqual([r.status, r.collectedUnits, r.code, r.canCancel], ["collected", 2, "", false]);
  assert.deepEqual(r.history.map((l) => l.type), ["sent", "opened", "held", "ready", "collected"]);
  const text = JSON.stringify(r);
  assert.ok(!text.includes(x.desk.name) && !text.includes("bagNumber") && !text.includes(String(x.desk._id)), "no staff or bag details");
  await b.agrees(x.bid);
});

test("a request needs clear details and consent, and never stores a CNIC or patient details", async (t) => {
  if (h.skip(t)) return;
  await setup(0);
  const refused = async (over, field) => {
    const r = await post(x.person, "/blood-requests", ask(over));
    assert.equal(r.status, 400, JSON.stringify([over, r.body]));
    assert.ok(r.body.errors[field], field);
  };
  await refused({ bloodGroup: "Q" }, "bloodGroup");
  await refused({ component: "" }, "component");
  await refused({ units: 0 }, "units");
  await refused({ units: 21 }, "units");
  await refused({ urgency: "soon" }, "urgency");
  await refused({ urgency: "planned" }, "neededOn");
  await refused({ urgency: "planned", neededOn: h.day(-1) }, "neededOn");
  await refused({ urgency: "planned", neededOn: h.day(31) }, "neededOn");
  await refused({ contactPhone: "" }, "contactPhone");
  await refused({ contactPhone: "abc" }, "contactPhone");
  await refused({ consent: false }, "consent");
  await refused({ consent: "yes" }, "consent");
  await refused({ branchId: "x" }, "branchId");
  assert.equal(await Request().countDocuments({ branchId: x.bid }), 0);
  const id = await send({ patientName: "Someone", cnic: "35202-1234567-1", age: 40 });
  assert.ok(!/Someone|35202/.test(JSON.stringify(await stored(id))));
});

test("the same tap sends one request, and the open limit holds when many are sent at once", async (t) => {
  if (h.skip(t)) return;
  await setup(0);
  const key = b.key();
  const same = await Promise.all(Array.from({ length: 12 }, () => post(x.person, "/blood-requests", ask(), key)));
  assert.deepEqual([...new Set(same.map((r) => r.status))], [201]);
  assert.equal(new Set(same.map((r) => r.body.request.id)).size, 1);
  assert.equal(await h.M.Activity.countDocuments({ organizationId: x.orgId, type: "blood_request_received" }), 1);
  assert.equal((await post(x.person, "/blood-requests", ask({ units: 3 }))).body.code, "DUPLICATE");

  const second = await h.makeUser();
  const groups = ["O+", "O-", "A+", "A-", "B+", "B-", "AB+", "AB-"];
  const many = await Promise.all(groups.map((bloodGroup) => post(second, "/blood-requests", ask({ bloodGroup }))));
  assert.equal(many.filter((r) => r.status === 201).length, 5);
  assert.ok(many.filter((r) => r.status !== 201).every((r) => r.body.code === "TOO_MANY_OPEN"));
  assert.equal(await Request().countDocuments({ userId: second._id, open: true }), 5);
  const third = await h.makeUser();
  const twins = await Promise.all([1, 2, 3].map(() => post(third, "/blood-requests", ask())));
  assert.equal(twins.filter((r) => r.status === 201).length, 1, "three different taps for the same blood");

  // Closing one makes room.
  const open = (await h.call(second, "GET", "/blood-requests?show=open")).body.items;
  ok(await post(second, `/blood-requests/${open[0].id}/cancel`));
  assert.equal((await post(second, "/blood-requests", ask({ bloodGroup: open[0].bloodGroup }))).status, 201);
  // The answer stored with the key holds no phone number.
  const keys = await b.models().Key.find({ actorId: { $in: [x.person._id, second._id] } }).lean();
  assert.ok(!JSON.stringify(keys).includes("1234567"));
});

test("only a bank that may serve takes requests or holds blood, and never from its own staff", async (t) => {
  if (h.skip(t)) return;
  await setup();
  assert.equal((await post(x.desk, "/blood-requests", ask())).body.code, "OWN_ORGANIZATION");
  await h.M.Block.create({ blockerId: x.user._id, blockedId: x.person._id });
  assert.equal((await post(x.person, "/blood-requests", ask())).body.code, "BLOCKED");
  await h.M.Block.deleteMany({});
  const id = await send();
  const states = [
    [h.M.Organization, x.orgId, { status: "suspended" }, { status: "verified" }],
    [h.M.Organization, x.orgId, { type: "hospital" }, { type: "bloodbank" }],
    [h.M.Branch, x.bid, { status: "closed" }, { status: "active" }],
    [h.M.Branch, x.bid, { status: "under_review" }, { status: "active" }],
    [h.M.Branch, x.bid, { "licence.expiryDate": h.day(0) }, { "licence.expiryDate": h.day(200) }],
  ];
  const other = await h.makeUser();
  for (const [Model, _id, bad, good] of states) {
    await Model.updateOne({ _id }, { $set: bad });
    assert.ok([404, 409].includes((await post(other, "/blood-requests", ask())).status), JSON.stringify(bad));
    assert.notEqual((await staff(id, "hold")).status, 200, `hold ${JSON.stringify(bad)}`);
    await Model.updateOne({ _id }, { $set: good });
  }
  assert.equal((await post(other, "/blood-requests", ask({ branchId: "507f1f77bcf86cd799439011" }))).status, 404);
  // An old listing without an approved organization isn't a branch, so it can't be asked.
  const { _id, organizationId, branchId, ...copy } = x.listing;
  const old = await h.M.BloodBank.create({ ...copy, name: "Old bank", user: other._id });
  assert.equal((await post(x.person, "/blood-requests", ask({ branchId: String(old._id) }))).status, 404);
  assert.equal((await stored(id)).status, "sent");
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 6 });
});

test("the bank asks, the answer time stops, and goes on after the reply", async (t) => {
  if (h.skip(t)) return;
  await setup(0);
  const start = Date.now();
  const S1 = svc();
  const id = (await S1.create(x.person, ask(), { key: b.key(), now: start })).request.id;
  assert.equal(+(await stored(id)).dueAt, start + 2 * HOUR);
  assert.ok((await staff(id, "ask", { question: "?" })).body.errors.question);
  await S1.ask(x.desk, x.orgId, id, { question: "Which ward is it?" }, { key: b.key(), now: start + HOUR });
  let r = await stored(id);
  assert.deepEqual([r.status, r.answerMsLeft, +r.dueAt], ["needs_info", HOUR, start + 3 * HOUR]);
  // Rewording doesn't add time.
  await S1.ask(x.desk, x.orgId, id, { question: "Which ward and floor?" }, { key: b.key(), now: start + 1.5 * HOUR });
  r = await stored(id);
  assert.deepEqual([r.questions.length, +r.dueAt, r.answerMsLeft], [1, start + 3 * HOUR, HOUR]);
  assert.ok((await post(x.person, `/blood-requests/${id}/answer`, { answer: " " })).body.errors.answer);
  await S1.answer(x.person, id, { answer: "Ward 4" }, { key: b.key(), now: start + 2.5 * HOUR });
  r = await stored(id);
  assert.deepEqual([r.status, +r.dueAt, r.questions[0].answer], ["checking", start + 3.5 * HOUR, "Ward 4"]);
  assert.equal((await post(x.person, `/blood-requests/${id}/answer`, { answer: "again" })).body.code, "ALREADY_CHANGED");
  // Asked at the last minute: staff still get time to read the reply.
  await S1.ask(x.desk, x.orgId, id, { question: "Phone is off?" }, { key: b.key(), now: start + 3.5 * HOUR - 1 });
  await S1.answer(x.person, id, { answer: "Try now" }, { key: b.key(), now: start + 4 * HOUR });
  assert.equal(+(await stored(id)).dueAt, start + 4.5 * HOUR);
});

test("requests nobody answers and blood nobody collects close by themselves, once", async (t) => {
  if (h.skip(t)) return;
  await setup(4);
  const S1 = svc();
  const start = Date.now();
  const make = async (over) => (await S1.create(x.person, ask(over), { key: b.key(), now: start })).request.id;
  const urgent = await make({});
  const planned = await make({ component: "plasma", urgency: "planned", neededOn: h.day(5) });
  const today = await make({ component: "cryo", urgency: "planned", neededOn: h.day(0) });
  const silent = await make({ component: "platelets" });
  await S1.ask(x.desk, x.orgId, silent, { question: "Which hospital?" }, { key: b.key(), now: start });
  assert.equal(+(await stored(planned)).dueAt, start + 24 * HOUR);
  const endOfDay = Date.parse(`${h.day(1)}T00:00:00+05:00`);
  assert.equal(+(await stored(today)).dueAt, Math.max(endOfDay, start + 30 * MIN), "ends with the day it was needed");

  // The time is over but no job has run: nothing can be done with it any more, and it closes.
  const late = start + 2 * HOUR;
  await assert.rejects(S1.hold(x.desk, x.orgId, urgent, {}, { key: b.key(), now: late }), { code: "TIME_ENDED" });
  let r = await stored(urgent);
  assert.deepEqual([r.status, r.closedReason, r.open], ["not_answered", "bank_did_not_answer", false]);
  await Promise.all([S1.runDue({ now: late }), S1.runDue({ now: late })]);
  r = await stored(silent);
  assert.deepEqual([r.status, r.closedReason, r.history.filter((l) => l.type === "not_answered").length], ["not_answered", "no_reply_to_bank", 1]);
  assert.equal((await stored(planned)).open, true);

  // Held: the deadline people see, then the extra time, then the bags are free again.
  await S1.hold(x.desk, x.orgId, planned, {}, { key: b.key(), now: start }).then(() => assert.fail(), (e) => assert.equal(e.code, "NOT_ENOUGH_UNITS"));
  const id = await make({});
  await S1.hold(x.desk, x.orgId, id, { minutes: 60 }, { key: b.key(), now: start });
  await S1.markReady(x.desk, x.orgId, id, {}, { key: b.key(), now: start });
  await S1.runDue({ now: start + 89 * MIN });
  assert.equal((await stored(id)).status, "ready", "extra time after the deadline");
  await assert.rejects(S1.handover(x.desk, x.orgId, id, { checkedHow: "Saw the person" }, { key: b.key(), now: start + 90 * MIN }), { code: "TIME_ENDED" });
  r = await stored(id);
  assert.deepEqual([r.status, r.code], ["not_collected", ""]);
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 4 });
  await b.agrees(x.bid);
});

test("cancelling frees the bags at once; declining always gives a reason", async (t) => {
  if (h.skip(t)) return;
  await setup(4);
  let id = await ready();
  assert.equal((await post(x.person, `/blood-requests/${id}/cancel`)).body.request.status, "cancelled");
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 4 });
  assert.equal((await staff(id, "handover", { checkedHow: "Saw the person" })).body.message, "The person who asked cancelled this request.");

  id = await held();
  assert.ok((await staff(id, "decline", {})).body.errors.reason);
  assert.ok((await staff(id, "decline", { reason: "other" })).body.errors.note);
  ok(await staff(id, "decline", { reason: "bag_problem", note: "Please call us" }));
  const r = await mine(id);
  assert.deepEqual([r.status, r.closedReason, r.closedNote], ["not_provided", "bag_problem", "Please call us"]);
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 4 });
  await b.agrees(x.bid);
});

test("some of the bags: fewer held, one swapped, one not given", async (t) => {
  if (h.skip(t)) return;
  await setup(3);
  const id = await send({ units: 4 });
  assert.equal((await staff(id, "hold")).body.code, "NOT_ENOUGH_UNITS");
  assert.ok((await staff(id, "hold", { units: 5 })).body.errors.units);
  ok(await staff(id, "hold", { units: 2 }));
  assert.deepEqual([(await mine(id)).units, (await mine(id)).heldUnits], [4, 2]);
  ok(await staff(id, "ready"));
  const bags = async () => (await h.call(x.desk, "GET", S(id))).body.bags.map((u) => u.id);
  let [first] = await bags();
  let s = ok(await staff(id, "bags", { removeUnitIds: [first], removeTo: "discarded", reason: "damaged", addUnits: 1 }));
  assert.deepEqual([s.status, s.heldUnits], ["held", 2], "a new bag has to be checked again");
  assert.deepEqual(await b.states({ branchId: x.bid }), { held: 2, discarded: 1 });
  await b.stock(x.user, x.orgId, x.bid, { units: 5 });
  assert.ok((await staff(id, "bags", { addUnits: 3 })).body.errors.addUnits, "not more than was asked for");
  ok(await staff(id, "ready"));
  [first] = await bags();
  assert.ok((await staff(id, "handover", { checkedHow: "CNIC seen", unitIds: [first] })).body.errors.notGivenReason);
  s = ok(await staff(id, "handover", { checkedHow: "Original CNIC seen", unitIds: [first], notGivenReason: "One was enough" }));
  assert.deepEqual([s.collectedUnits, s.heldUnits, s.collectedBy], [1, 2, "other"]);
  assert.equal(s.history.at(-1).note, "Original CNIC seen", "handing over without the code is on record");
  await b.agrees(x.bid);
});

test("when the person isn't sure, the bank chooses the component; otherwise it can't be changed", async (t) => {
  if (h.skip(t)) return;
  await setup(2);
  await b.stock(x.user, x.orgId, x.bid, { units: 1, component: "whole_blood" });
  const id = await send({ component: "not_sure", units: 1 });
  assert.equal((await h.call(x.desk, "GET", S(id, "/bags"))).body.bags.length, 3);
  assert.ok((await staff(id, "hold", {})).body.errors.component);
  ok(await staff(id, "hold", { component: "whole_blood" }));
  assert.equal((await mine(id)).heldComponent, "whole_blood");
  const plasma = await send({ component: "plasma" });
  assert.equal((await staff(plasma, "hold", { component: "red_cells" })).body.code, "NOT_ENOUGH_UNITS");
  await b.agrees(x.bid);
});

test("a hold can be longer only up to the bank's limit, counted from its start", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const S1 = svc();
  const start = Date.now();
  const id = await send();
  assert.ok((await staff(id, "hold", { minutes: 24 * 60 + 1 })).body.errors.minutes);
  assert.ok((await staff(id, "hold", { minutes: 1 })).body.errors.minutes);
  await S1.hold(x.desk, x.orgId, id, { minutes: 60 }, { key: b.key(), now: start });
  await assert.rejects(S1.extend(x.desk, x.orgId, id, { minutes: 30 }, { key: b.key(), now: start }), (e) => !!e.fields.minutes);
  await assert.rejects(S1.extend(x.desk, x.orgId, id, {}, { key: b.key(), now: start }), (e) => !!e.fields.minutes);
  await S1.extend(x.desk, x.orgId, id, { minutes: 23 * 60 }, { key: b.key(), now: start + HOUR });
  const r = await stored(id);
  assert.deepEqual([+r.holdUntil, +r.dueAt], [start + 24 * HOUR, start + 24.5 * HOUR]);
  await assert.rejects(S1.extend(x.desk, x.orgId, id, { minutes: 24 * 60 }, { key: b.key(), now: start + 2 * HOUR }), { code: "HOLD_TOO_LONG" });
  await b.agrees(x.bid);
});

test("each person sees and does only their part", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const second = await b.secondBranch(x.org, x.branch);
  const officer = await b.member(x.orgId, "inventory_officer");
  const local = await b.member(x.orgId, "manager", [second._id]);
  const stranger = await h.makeUser();
  const id = await held();
  const steps = { open: {}, ask: { question: "Which ward?" }, hold: {}, ready: {}, bags: { addUnits: 1 }, extend: { minutes: 600 }, handover: { checkedHow: "Saw them" }, decline: { reason: "no_stock" } };
  for (const [step, body] of Object.entries(steps)) {
    assert.equal((await staff(id, step, body, officer)).status, 403, `stock officer ${step}`);
    assert.equal((await staff(id, step, body, local)).status, 403, `other branch ${step}`);
    assert.equal((await staff(id, step, body, stranger)).status, 404, `stranger ${step}`);
    assert.equal((await staff(id, step, body, x.person)).status, 404, `the person who asked ${step}`);
    assert.equal((await staff(id, step, body, null)).status, 401, `signed out ${step}`);
  }
  // The stock officer sees what blood is needed, and nothing about the person.
  const seen = await h.call(officer, "GET", S(id));
  assert.equal(seen.body.request.bloodGroup, "O+");
  assert.ok(!/Bilal|1234567|Mayo/.test(JSON.stringify(seen.body)));
  assert.deepEqual(seen.body.request.actions, []);
  assert.ok(!/Bilal|1234567|Mayo/.test(JSON.stringify((await h.call(officer, "GET", `${S()}?tab=held`)).body)));
  assert.equal((await h.call(x.desk, "GET", S(id))).body.request.contactPhone, "0300 1234567");
  assert.equal((await h.call(local, "GET", S(id))).status, 403);
  assert.equal((await h.call(local, "GET", `${S()}?tab=held`)).body.items.length, 0);
  // Someone else's request doesn't exist for them.
  for (const [method, rest] of [["GET", ""], ["POST", "/cancel"], ["POST", "/answer"], ["PUT", "/contact"]]) {
    const r = await h.call(stranger, method, `/blood-requests/${id}${rest}`, method === "GET" ? undefined : { answer: "x", contactPhone: "0300 1111111" }, { "idempotency-key": b.key() });
    assert.equal(r.status, 404, rest);
  }
  // Another bank can't reach it through its own workspace.
  const other = await h.approvedOrg(await h.makeAdmin());
  assert.equal((await h.call(other.user, "GET", `/organizations/workspace/${other.orgId}/blood-requests/${id}`)).status, 404);
  assert.equal((await post(other.user, `/organizations/workspace/${other.orgId}/blood-requests/${id}/decline`, { reason: "no_stock" })).status, 404);
  assert.equal((await stored(id)).status, "held");

  // The phone number goes away for staff 30 days after the request closed.
  ok(await staff(id, "decline", { reason: "no_stock" }));
  const at = async (days) => (await svc().get(x.desk, x.orgId, id, { now: Date.now() + days * 24 * HOUR })).request.contactPhone;
  assert.deepEqual([await at(29), await at(31)], ["0300 1234567", ""]);
});

test("the person can correct the phone number while the request is open", async (t) => {
  if (h.skip(t)) return;
  await setup(2);
  const id = await held();
  const put = (body) => h.call(x.person, "PUT", `/blood-requests/${id}/contact`, body, { "idempotency-key": b.key() });
  assert.equal((await put({ contactPhone: "1" })).status, 400);
  assert.equal(ok(await put({ contactPhone: "0311 7654321", contactName: "Sana" })).contactPhone, "0311 7654321");
  assert.equal((await stored(id)).status, "held");
  ok(await post(x.person, `/blood-requests/${id}/cancel`));
  assert.equal((await put({ contactPhone: "0311 0000000" })).body.code, "ALREADY_CHANGED");
});

test("many staff and the person at the same moment: one final answer", async (t) => {
  if (h.skip(t)) return;
  await setup(40);
  const id = await send();
  assert.deepEqual(tally(await Promise.all(Array.from({ length: 10 }, () => staff(id, "hold")))), { ok: 1, ALREADY_CHANGED: 9 });
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 38, held: 2 });
  ok(await staff(id, "decline", { reason: "no_stock" }));
  const wins = {};
  for (let i = 0; i < 12; i += 1) {
    const r = await ready();
    const race = [() => staff(r, "handover", { checkedHow: "Saw the person" }), () => post(x.person, `/blood-requests/${r}/cancel`), () => staff(r, "decline", { reason: "cannot_reach" }), () => svc().runDue({ now: Date.now() + 7 * HOUR })];
    await Promise.all((i % 2 ? race : race.reverse()).map((f) => f()));
    const end = await stored(r);
    wins[end.status] = (wins[end.status] || 0) + 1;
    assert.equal(end.history.filter((l) => ["collected", "cancelled", "not_provided", "not_collected"].includes(l.status)).length, 1);
  }
  const s = await b.states({ branchId: x.bid });
  assert.deepEqual([s.held || 0, s.issued || 0], [0, (wins.collected || 0) * 2], JSON.stringify(wins));
  // Two requests, blood for one.
  await setup(2);
  const [p1, p2] = [await send(), await send({}, await h.makeUser())];
  assert.deepEqual(tally(await Promise.all([staff(p1, "hold"), staff(p2, "hold")])), { ok: 1, NOT_ENOUGH_UNITS: 1 });
  await b.agrees(x.bid);
});

test("if saving the request fails, its bags aren't touched, and the reverse", async (t) => {
  if (h.skip(t)) return;
  await setup(4);
  const waiting = await send();
  x.person = await h.makeUser(); // one person can't have two open requests for the same blood
  const reserved = await ready();
  const [bag] = (await h.call(x.desk, "GET", S(reserved))).body.bags;
  const all = async () => JSON.stringify(await Promise.all([Request(), ...Object.values(b.models())].map((M) => M.find({}).sort({ _id: 1 }).lean())));
  const before = await all();
  const { Hold, Unit, Ledger } = b.models();
  const cut = async (Model, method, work) => {
    const real = Model[method];
    Model[method] = () => { throw new Error("power cut"); };
    try { return await work(); } finally { Model[method] = real; }
  };
  const quiet = console.error;
  console.error = () => {};
  t.after(() => { console.error = quiet; });
  const R = [Request(), "findOneAndUpdate"];
  const H = [Hold, "findOneAndUpdate"];
  const bags = [[Unit, "updateMany"], [Ledger, "insertMany"]];
  const flows = {
    hold: [() => staff(waiting, "hold", { units: 1 }), [R, [Hold, "create"], ...bags]],
    handover: [() => staff(reserved, "handover", { checkedHow: "Saw the person" }), [R, H, ...bags]],
    change: [() => staff(reserved, "bags", { removeUnitIds: [bag.id] }), [R, H, ...bags]],
    decline: [() => staff(reserved, "decline", { reason: "no_stock" }), [R, H, ...bags]],
    cancel: [() => post(x.person, `/blood-requests/${reserved}/cancel`), [R, H, ...bags]],
    extend: [() => staff(reserved, "extend", { minutes: 600 }), [R, H]],
  };
  for (const [name, [flow, points]] of Object.entries(flows)) {
    for (const [Model, method] of points) {
      assert.equal((await cut(Model, method, flow)).status, 500, `${name} ${method}`);
      assert.equal(await all(), before, `${name} ${method}: nothing saved`);
    }
  }
  // The job meets the same failure: it goes on with the others and tries again later.
  const later = Date.now() + 30 * HOUR;
  await cut(Hold, "findOneAndUpdate", () => svc().runDue({ now: later }));
  assert.deepEqual([(await stored(waiting)).status, (await stored(reserved)).status], ["not_answered", "ready"]);
  await svc().runDue({ now: later });
  assert.equal((await stored(reserved)).status, "not_collected");
  await b.agrees(x.bid);
});

test("suspending a bank closes waiting requests and keeps held blood for collection", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const reserved = await held();
  const waiting = await send({}, await h.makeUser());
  const admin = await h.makeAdmin();
  const r = await h.call(admin, "POST", h.A(x.app.id, "/suspend"), { reason: "Licence question for the authority" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const w = await stored(waiting);
  assert.deepEqual([w.status, w.closedReason, (await stored(reserved)).status], ["not_provided", "bank_unavailable", "held"]);
  // The person can still cancel, and the time still ends.
  ok(await post(x.person, `/blood-requests/${reserved}/cancel`));
  await b.agrees(x.bid);
});

test("a branch whose own licence ran out stops within a minute, without anyone doing anything", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const second = await b.secondBranch(x.org, x.branch);
  const a = await send();
  const other = await send({ branchId: String(second._id) });
  await h.M.Branch.updateOne({ _id: second._id }, { $set: { "licence.expiryDate": h.day(0) } });
  await require("../services/bloodBank/jobs").runMinute();
  assert.deepEqual([(await stored(a)).status, (await stored(other)).status], ["sent", "not_provided"]);
});

test("a branch can't close while blood is held or in stock, and its waiting requests end", async (t) => {
  if (h.skip(t)) return;
  await setup(0);
  const second = await b.secondBranch(x.org, x.branch);
  const bid = String(second._id);
  const batch = await b.stock(x.user, x.orgId, bid, { units: 2 });
  const id = await held({ branchId: bid });
  const close = () => h.call(x.user, "POST", `/organizations/workspace/${x.orgId}/branches/${bid}/close`, { reason: "Moving away" });
  assert.equal((await close()).body.code, "BLOOD_STILL_HELD");
  ok(await staff(id, "decline", { reason: "other", note: "We are closing" }));
  assert.equal((await close()).body.code, "STOCK_LEFT");
  await b.post(x.user, x.orgId, `/batches/${batch}/transfer`, { units: 2, toBranchId: x.bid });
  const waiting = await send({ branchId: bid }, await h.makeUser());
  assert.equal((await close()).status, 200);
  assert.equal((await stored(waiting)).status, "not_provided");
});

test("staff lists: urgent first, then by the day it is needed, with counts and pages", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const later = await send({ urgency: "planned", neededOn: h.day(9) });
  const sooner = await send({ urgency: "planned", neededOn: h.day(2) }, await h.makeUser());
  const urgent = await send({}, await h.makeUser());
  const list = async (q = "") => (await h.call(x.desk, "GET", S() + q)).body;
  assert.deepEqual((await list()).items.map((r) => r.id), [urgent, sooner, later]);
  ok(await staff(sooner, "hold"));
  ok(await staff(later, "decline", { reason: "no_stock" }));
  assert.deepEqual((await list()).counts, { waiting: 1, needs_info: 0, held: 1, ready: 0 });
  assert.deepEqual((await list("?tab=closed")).items.map((r) => r.id), [later]);
  for (let i = 0; i < 21; i += 1) await send({}, await h.makeUser());
  const one = await list();
  const two = await list("?page=2");
  assert.deepEqual([one.items.length, one.hasMore, two.items.length, two.hasMore], [20, true, 2, false]);
  assert.equal(new Set([...one.items, ...two.items].map((r) => r.id)).size, 22);
});

test("the daily check notices a reservation that disagrees with its hold", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const id = await held();
  const { checkBranch } = require("../services/bloodBank/reconcile");
  const kinds = async () => (await checkBranch(x.bid)).problems.map((p) => p.kind);
  assert.deepEqual(await kinds(), []);
  await Request().collection.updateOne({ _id: (await stored(id))._id }, { $set: { heldUnits: 1 } });
  assert.deepEqual(await kinds(), ["request_differs_from_hold"]);
  await Request().collection.updateOne({ _id: (await stored(id))._id }, { $set: { status: "cancelled", open: false } });
  assert.deepEqual(await kinds(), ["hold_without_request"]);
});

test("the Donor-Seeker requests and the current reservations are untouched", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const Donor = require("../models/bloodRequestModel");
  const before = [await Donor.countDocuments(), await h.M.Reservation.countDocuments()];
  await ready();
  assert.deepEqual([await Donor.countDocuments(), await h.M.Reservation.countDocuments()], before);
  const r = await h.call(await h.makeUser(), "POST", "/reservations", { bankId: String(x.listing._id), bloodGroup: "A+", units: 1 });
  assert.equal(r.status, 201, "the current reservation flow still works");
});
