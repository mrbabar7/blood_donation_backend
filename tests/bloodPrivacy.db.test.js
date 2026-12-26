// Personal details in blood bank requests: erased some time after closing, or at once when
// the account is deleted, while the blood stays traceable.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bloodprivacy", replicaSet: true });
const b = require("./helpers/bloodBank")(h);

const DAY = 24 * 3600e3;
const svc = () => require("../services/bloodBank/requests");
const privacy = () => require("../services/bloodBank/privacy");
const Request = () => require("../models/bloodBankRequestModel");
const PRIVATE = /Bilal|1234567|Mayo|Ward 4|Which ward|Sorry Bilal/;
let x;

async function setup() {
  const o = await h.approvedOrg(await h.makeAdmin());
  x = { ...o, bid: String(o.branch._id), person: await h.makeUser() };
  await b.stock(o.user, o.orgId, x.bid, { units: 6 });
  return x;
}
const k = () => ({ key: b.key() });
const send = async (over = {}, who = x.person) =>
  (await svc().create(who, { branchId: x.bid, bloodGroup: "O+", component: "red_cells", units: 2, urgency: "urgent", contactName: "Bilal", contactPhone: "0300 1234567", hospital: "Mayo", consent: true, ...over }, k())).request.id;
const staff = (step, id, input = {}) => svc()[step](x.user, x.orgId, id, input, k());
const stored = (id) => Request().findById(id).lean();

test("30 days after closing the details are erased, and the blood can still be traced", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const id = await send();
  await staff("ask", id, { question: "Which ward?" });
  await svc().answer(x.person, id, { answer: "Ward 4" }, k());
  await staff("hold", id);
  await staff("markReady", id);
  await staff("handover", id, { checkedHow: "Original card seen" });
  const said = await send();
  await staff("decline", said, { reason: "other", note: "Sorry Bilal" });
  const open = await send();
  assert.match(JSON.stringify([await stored(id), await stored(said)]), PRIVATE);

  assert.equal(await privacy().eraseOld({ now: Date.now() + 29 * DAY }), 0);
  assert.equal(await privacy().eraseOld({ now: Date.now() + 30 * DAY + 1000 }), 2);
  assert.equal(await privacy().eraseOld({ now: Date.now() + 31 * DAY }), 0, "once");
  const r = await stored(id);
  assert.ok(!PRIVATE.test(JSON.stringify([r, await stored(said)])));
  assert.deepEqual([r.status, r.collectedUnits, r.bloodGroup, r.history.length > 5], ["collected", 2, "O+", true]);
  assert.equal(r.history.at(-1).note, "Original card seen", "how the person was checked stays on record");
  assert.equal(await b.models().Unit.countDocuments({ holdId: null, state: "issued", branchId: x.bid }), 2);
  assert.equal(await b.models().Ledger.countDocuments({ holdId: r.holdId, to: "issued" }), 2, "which bags were given");
  assert.match(JSON.stringify(await stored(open)), PRIVATE, "an open request keeps what the bank needs");
  await b.agrees(x.bid);
});

test("deleting the account ends open requests, frees the bags and erases the details at once", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const held = await send();
  await staff("hold", held);
  const waiting = await send({ bloodGroup: "A+" });
  const old = await send({ bloodGroup: "B+" });
  await svc().cancel(x.person, old, {}, k());
  const someoneElse = await send({}, await h.makeUser());
  await require("../services/bloodBank/alerts").settled();
  h.notes.length = 0;

  await require("../services/organizations/applications").closeForAccount(x.person._id);
  await h.M.User.deleteOne({ _id: x.person._id });
  for (const id of [held, waiting, old]) {
    const r = await stored(id);
    assert.deepEqual([r.open, r.status, PRIVATE.test(JSON.stringify(r))], [false, "cancelled", false]);
  }
  assert.equal((await stored(held)).closedReason, "account_closed");
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 6 });
  assert.equal((await stored(someoneElse)).open, true);
  assert.equal(await b.models().Key.countDocuments({ actorId: x.person._id }), 0);
  await require("../services/bloodBank/alerts").settled();
  assert.deepEqual(h.notes.map((n) => n.data.event), ["blood_cancelled_held"], "the bank is told the bags are back");
  await b.agrees(x.bid);
});

test("if cleaning up fails the account can still be deleted, and the daily job finishes it", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const id = await send();
  await staff("hold", id);
  const { Hold } = b.models();
  const real = Hold.findOneAndUpdate;
  const quiet = console.error;
  console.error = () => {};
  Hold.findOneAndUpdate = () => { throw new Error("power cut"); };
  await privacy().forgetPersonQuietly(x.person._id);
  Hold.findOneAndUpdate = real;
  console.error = quiet;
  assert.equal((await stored(id)).status, "held");
  await h.M.User.deleteOne({ _id: x.person._id });
  await require("../services/bloodBank/jobs").runDaily();
  const r = await stored(id);
  assert.deepEqual([r.status, PRIVATE.test(JSON.stringify(r))], ["cancelled", false]);
  assert.deepEqual(await b.states({ branchId: x.bid }), { free: 6 });
});

test("both other ways to delete an account clean up too", async (t) => {
  if (h.skip(t)) return;
  await setup();
  const bcrypt = require("bcrypt");
  await h.M.User.updateOne({ _id: x.person._id }, { $set: { password: await bcrypt.hash("right-password", 4) } });
  let id = await send();
  const answer = () => { const res = { code: 200, status(c) { res.code = c; return res; }, json(j) { res.body = j; return res; }, clearCookie() {} }; return res; };
  let res = answer();
  await require("../controllers/accountController/userController").deleteAccount({ user: { _id: x.person._id, id: String(x.person._id) }, body: { password: "right-password" }, headers: {} }, res);
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.deepEqual([(await stored(id)).open, PRIVATE.test(JSON.stringify(await stored(id)))], [false, false]);

  const second = await h.makeUser();
  id = await send({}, second);
  const DataRequest = require("../models/dataRequestModel");
  const d = await DataRequest.collection.insertOne({ userId: second._id, type: "deletion", requesterName: "S", status: "pending" });
  res = answer();
  await require("../controllers/admin/privacyController").fulfillDataRequest({ params: { id: String(d.insertedId) }, admin: await h.makeAdmin("platform_admin") }, res);
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.deepEqual([(await stored(id)).open, PRIVATE.test(JSON.stringify(await stored(id)))], [false, false]);
});
