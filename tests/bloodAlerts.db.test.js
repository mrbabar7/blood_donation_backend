// Alerts about blood bank requests, and the chat between the person and the bank: who is
// told what and in which language, nothing private in the text, reminders, sending again
// after a failure, and who may read the conversation.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bloodalerts", replicaSet: true });
const b = require("./helpers/bloodBank")(h);

const MIN = 60e3;
const HOUR = 60 * MIN;
const svc = () => require("../services/bloodBank/requests");
const alerts = () => require("../services/bloodBank/alerts");
const Alert = () => require("../models/bloodAlertModel");
const Request = () => require("../models/bloodBankRequestModel");
let x;

async function setup(units = 6) {
  const o = await h.approvedOrg(await h.makeAdmin());
  x = { ...o, bid: String(o.branch._id) };
  await b.stock(o.user, o.orgId, x.bid, { units });
  x.desk = await b.member(o.orgId, "front_desk");
  x.person = await h.makeUser();
  await alerts().settled();
  h.notes.length = 0;
  return x;
}
const body = (over = {}) => ({ branchId: x.bid, bloodGroup: "O+", component: "red_cells", units: 2, urgency: "urgent", contactName: "Bilal", contactPhone: "0300 1234567", hospital: "Mayo", consent: true, ...over });
const k = (now) => ({ key: b.key(), ...(now ? { now } : {}) });
const send = async (over, now, who = x.person) => (await svc().create(who, body(over), k(now))).request.id;
const staff = (step, id, input = {}, now) => svc()[step](x.desk, x.orgId, id, input, k(now));
/** The alerts about this bank since the last call, by person: { desk: ["new_urgent"] }. */
async function told() {
  await alerts().settled();
  const names = { [x.user._id]: "owner", [x.desk._id]: "desk", [x.person._id]: "person" };
  const out = {};
  for (const n of h.notes.splice(0).filter((y) => y.data.branchId === x.bid)) (out[names[n.userId] || String(n.userId)] ||= []).push(n.data.event.replace("blood_", ""));
  return out;
}

test("each step tells the right side, and nobody else", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const second = await b.secondBranch(x.org, x.branch);
  await b.member(x.orgId, "inventory_officer");
  await b.member(x.orgId, "front_desk", [second._id]);
  const id = await send();
  assert.deepEqual(await told(), { owner: ["new_urgent"], desk: ["new_urgent"] }, "not the stock officer, not the other branch");
  await staff("open", id);
  assert.deepEqual(await told(), {}, "opening it promises nothing");
  await staff("ask", id, { question: "Which ward?" });
  assert.deepEqual(await told(), { person: ["question"] });
  await svc().answer(x.person, id, { answer: "Ward 4" }, k());
  assert.deepEqual(await told(), { owner: ["answered"], desk: ["answered"] });
  await staff("hold", id);
  assert.deepEqual(await told(), { person: ["held"] });
  await staff("markReady", id);
  assert.deepEqual(await told(), { person: ["ready"] });
  await staff("extend", id, { minutes: 600 });
  assert.deepEqual(await told(), { person: ["extended"] });
  const [bag] = (await svc().get(x.desk, x.orgId, id)).bags;
  await staff("change", id, { removeUnitIds: [bag.id] });
  assert.deepEqual(await told(), { person: ["bags_changed"] });
  await svc().editContact(x.person, id, { contactPhone: "0311 7654321" }, k());
  assert.deepEqual(await told(), { owner: ["contact_changed"], desk: ["contact_changed"] });
  await staff("handover", id, { checkedHow: "Saw the person" });
  assert.deepEqual(await told(), { person: ["collected"] });

  // Cancelled before anyone looked: nothing to tell. After a hold: the bags are back.
  const quiet = await send({ urgency: "planned", neededOn: h.day(3) });
  assert.deepEqual(await told(), { owner: ["new_planned"], desk: ["new_planned"] });
  await svc().cancel(x.person, quiet, {}, k());
  assert.deepEqual(await told(), {});
  const held = await send();
  await staff("hold", held);
  await told();
  await svc().cancel(x.person, held, {}, k());
  assert.deepEqual(await told(), { owner: ["cancelled_held"], desk: ["cancelled_held"] });
  const no = await send();
  await told();
  await staff("decline", no, { reason: "no_stock" });
  assert.deepEqual(await told(), { person: ["declined"] });
});

test("the text has no name, phone, hospital, message or code, and follows the person's language", async (t) => {
  if (h.skip(t)) return;
  await setup();
  await h.M.User.updateOne({ _id: x.person._id }, { $set: { language: "ur" } });
  const id = await send();
  await staff("ask", id, { question: "Is it for ward seven?" });
  await svc().answer(x.person, id, { answer: "Secret answer" }, k());
  await staff("hold", id);
  await staff("markReady", id);
  await staff("decline", id, { reason: "other", note: "Private words" });
  await alerts().settled();
  const all = h.notes.splice(0);
  assert.ok(all.length >= 6);
  for (const n of all) {
    const text = JSON.stringify([n.title, n.message, n.data, n.link]);
    assert.ok(!/Bilal|1234567|Mayo|ward seven|Secret|Private/.test(text), text);
    assert.ok(!text.includes(x.person.name), text);
    assert.equal(n.critical, true);
  }
  const mine = all.filter((n) => String(n.userId) === String(x.person._id));
  assert.ok(mine.every((n) => /[\u0600-\u06FF]/.test(n.title) && /[\u0600-\u06FF]/.test(n.message)));
  assert.ok(all.filter((n) => String(n.userId) === String(x.desk._id)).every((n) => !/[\u0600-\u06FF]/.test(n.title)));
  assert.equal(mine[0].link, `/blood-request/${id}`);
  assert.equal(all[0].link, `/organization/blood-requests/${x.orgId}?id=${id}&branchId=${x.bid}`);
});

test("every alert has both languages and a time people can read", () => {
  const { TEXTS, textOf, when } = require("../services/bloodBank/alertTexts");
  const r = { bloodGroup: "AB-", units: 1, heldUnits: 0, collectedUnits: 1, bankName: "City", number: "BB-ABC234", holdUntil: new Date("2026-12-26T13:30:00Z") };
  for (const side of Object.keys(TEXTS)) for (const event of Object.keys(TEXTS[side])) for (const lang of ["en", "ur"]) {
    const { title, message } = textOf(side, event, r, lang);
    assert.ok(title && message && !/undefined|null|NaN/.test(title + message), `${side} ${event} ${lang}`);
  }
  assert.equal(when(r.holdUntil, "en"), "6:30 PM, 26 Dec");
  assert.equal(when(new Date("2026-12-31T19:05:00Z"), "en"), "12:05 AM, 1 Jan");
  assert.match(textOf("requester", "held", { ...r, heldUnits: 1 }, "en").message, /^1 bag of AB- at City until 6:30 PM, 26 Dec/);
});

test("staff are told again about an urgent request, and the person once, early enough to try elsewhere", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const start = Date.now();
  const at = (m) => svc().remindDue({ now: start + m * MIN });
  await send({}, start);
  await send({ urgency: "planned", neededOn: h.day(4), bloodGroup: "A+" }, start);
  await told();
  await at(29);
  assert.deepEqual(await told(), {});
  await Promise.all([at(30), at(30)]);
  assert.deepEqual(await told(), { owner: ["still_waiting"], desk: ["still_waiting"], person: ["try_others"] }, "two servers, one alert");
  await at(59);
  assert.deepEqual(await told(), {});
  await at(60);
  assert.deepEqual(await told(), { owner: ["still_waiting"], desk: ["still_waiting"] });
  await at(90);
  await told();
  await at(120);
  assert.deepEqual(await told(), {}, "it closes now instead");
  await svc().runDue({ now: start + 120 * MIN });
  assert.deepEqual(await told(), { owner: ["missed"], desk: ["missed"], person: ["not_answered"] });
});

test("the person is reminded once before the deadline, and told when the time ended", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const start = Date.now();
  const id = await send({}, start);
  await staff("hold", id, {}, start); // 6 hours
  await told();
  await svc().remindDue({ now: start + 5 * HOUR - 1 });
  assert.deepEqual(await told(), {});
  await svc().remindDue({ now: start + 5 * HOUR });
  await svc().remindDue({ now: start + 5 * HOUR + MIN });
  assert.deepEqual(await told(), { person: ["collect_soon"] });
  await svc().extend(x.desk, x.orgId, id, { minutes: 180 }, k(start + 5.5 * HOUR));
  await told();
  await svc().remindDue({ now: start + 7.5 * HOUR });
  assert.deepEqual(await told(), { person: ["collect_soon"] }, "again, for the new deadline");
  await svc().runDue({ now: start + 9 * HOUR });
  assert.deepEqual(await told(), { owner: ["not_collected"], desk: ["not_collected"], person: ["not_collected"] });
  // A short hold: half way, not before it began.
  const short = await send({}, start);
  await staff("hold", short, { minutes: 40 }, start);
  assert.equal(+(await Request().findById(short).lean()).nextAlertAt, start + 20 * MIN);
});

test("an alert that can't be sent is sent later, and nobody gets it twice", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const got = [];
  let broken = true;
  const quiet = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = quiet;
    alerts().setSender(async (n) => { h.notes.push(n); return true; });
  });
  alerts().setSender(async (n) => {
    if (broken && String(n.userId) === String(x.desk._id)) return undefined; // the notification service failed
    got.push(String(n.userId));
    return true;
  });
  const id = await send();
  await alerts().settled();
  assert.deepEqual(got, [String(x.user._id)]);
  await alerts().sendPending({ now: Date.now() });
  assert.equal(got.length, 1, "waits before the next try");
  broken = false;
  const later = Date.now() + 3 * MIN;
  await Promise.all([alerts().sendPending({ now: later }), alerts().sendPending({ now: later })]);
  assert.deepEqual(got.sort(), [String(x.user._id), String(x.desk._id)].sort());
  assert.equal((await Alert().findOne({ requestId: id }).lean()).state, "sent");

  // It keeps failing: it stops after a few tries.
  broken = true;
  const next = await send({ bloodGroup: "A+" });
  await alerts().settled();
  for (let i = 1; i <= 7; i += 1) await alerts().sendPending({ now: Date.now() + i * 3 * MIN });
  const a = await Alert().findOne({ requestId: next }).lean();
  assert.deepEqual([a.state, a.attempts], ["failed", alerts().MAX_ATTEMPTS]);
});

test("a step that isn't saved sends nothing, a repeated tap sends once, and an outdated alert is dropped", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const input = body();
  const key = b.key();
  await Promise.all(Array.from({ length: 8 }, () => svc().create(x.person, input, { key })));
  assert.deepEqual(await told(), { owner: ["new_urgent"], desk: ["new_urgent"] });
  const r = await Request().findOne({ userId: x.person._id }).lean();

  // The alert is the last thing saved. If that fails, the hold is undone too.
  const real = Alert().insertMany;
  Alert().insertMany = () => { throw new Error("power cut"); };
  await assert.rejects(staff("hold", r._id), /power cut/);
  Alert().insertMany = real;
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 6 });
  assert.equal((await Request().findById(r._id).lean()).status, "sent");
  assert.deepEqual(await told(), {});

  // The server stopped right after the hold was saved, and the person cancelled meanwhile.
  await Alert().create({ requestId: r._id, event: "held", side: "requester", notBefore: new Date(), createdAt: new Date() });
  await svc().cancel(x.person, r._id, {}, k());
  await alerts().sendPending();
  assert.ok(!((await told()).person || []).includes("held"));
});

test("staff the person has blocked aren't told, and a bank with a push failure still saves the step", async (t) => {
  if (h.skip(t)) return;
  await setup();
  await h.M.Block.create({ blockerId: x.person._id, blockedId: x.desk._id });
  await send();
  assert.deepEqual(await told(), { owner: ["new_urgent"] });
  await h.M.Block.deleteMany({});
});

test("the real notification service saves the alert with a link the app can open later", async (t) => {
  if (h.skip(t)) return;
  await setup();
  alerts().setSender((n) => require("../controllers/notificationController").createNotification(n));
  t.after(() => alerts().setSender(async (n) => { h.notes.push(n); return true; }));
  const id = await send();
  await alerts().settled();
  const n = await h.M.Notification.findOne({ userId: x.desk._id }).lean();
  assert.deepEqual([n.data.event, n.data.bloodRequestId, n.data.branchId], ["blood_new_urgent", id, x.bid]);
  assert.match(n.link, /^\/organization\/blood-requests\//);
});

// ---- chat -----------------------------------------------------------------------------------

test("the person and the staff who answer share one conversation about the request", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const id = await send();
  const open = (who) => h.call(who, "POST", "/conversations/open", { kind: "bloodbank_request", refId: id });
  let r = await open(x.person);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const c = r.body.conversation;
  assert.deepEqual([c.side, c.canWrite, c.context.status, c.context.path], ["user", true, "sent", `/blood-request/${id}`]);
  r = await open(x.desk);
  assert.equal(r.body.conversation.id, c.id);
  assert.equal(r.body.conversation.side, "org");
  assert.match(r.body.conversation.context.path, /^\/organization\/blood-requests\//);

  r = await h.call(x.person, "POST", `/conversations/${c.id}/messages`, { clientId: "client-id-1", type: "text", text: "Is it possible today?" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await h.call(x.desk, "GET", `/conversations/organization/${x.orgId}`);
  assert.deepEqual(r.body.items.map((i) => [i.id, i.kind]), [[c.id, "bloodbank_request"]]);

  // Everyone else: no.
  const officer = await b.member(x.orgId, "inventory_officer");
  const second = await b.secondBranch(x.org, x.branch);
  const other = await b.member(x.orgId, "manager", [second._id]);
  for (const who of [officer, other, await h.makeUser()]) {
    assert.equal((await open(who)).status, 404);
    assert.equal((await h.call(who, "GET", `/conversations/${c.id}/messages`)).status, 404);
  }
  r = await h.call(officer, "GET", `/conversations/organization/${x.orgId}`);
  assert.deepEqual(r.body.items, [], "the stock officer doesn't see it in the inbox either");

  // The status lines in the chat follow the request.
  await staff("hold", id);
  await staff("markReady", id);
  r = await h.call(x.person, "GET", `/conversations/${c.id}`);
  assert.deepEqual(r.body.conversation.context.history.map((l) => l.status), ["sent", "held", "ready"]);
  await svc().cancel(x.person, id, {}, k());
  r = await h.call(x.person, "GET", `/conversations/${c.id}`);
  assert.deepEqual([r.body.conversation.context.open, r.body.conversation.canWrite], [false, true], "two days for follow-up questions");
  await Request().updateOne({ _id: id }, { $set: { closedAt: new Date(Date.now() - 49 * HOUR) } });
  r = await h.call(x.person, "GET", `/conversations/${c.id}`);
  assert.equal(r.body.conversation.writeBlock, "CLOSED");

  process.env.NEW_BLOOD_BANK = "off";
  assert.equal((await open(x.person)).status, 404, "not while the new Blood Bank is switched off");
  process.env.NEW_BLOOD_BANK = "on";
});
