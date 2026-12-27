// A blood bank's own report, and a paused branch on its dashboard, on a real MongoDB.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bloodreport" });
const b = require("./helpers/bloodBank")(h);

const W = (orgId, rest) => `/organizations/workspace/${orgId}${rest}`;
const DAY = 24 * 3600 * 1000;

test("a bank's report counts its own requests and bags, by branch and period", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const x = await h.approvedOrg(admin);
  const north = await b.secondBranch(x, x.branch, { name: "North" });
  const other = await h.approvedOrg(admin);
  const s = await h.makeUser();
  const at = (days, minutes = 0) => new Date(Date.now() - days * DAY + minutes * 60000);
  const make = (org, branchId, over) => h.bloodRequest(org, s, { organizationId: org.orgId, branchId, ...over });
  const setAt = (r, set) => h.M.BloodRequest.collection.updateOne({ _id: r._id }, { $set: set });
  const add = async (org, branchId, status, days, { bloodGroup = "O+", answered = null, closedReason = "" } = {}) => {
    const r = await make(org, branchId, { bloodGroup, status, open: false, closedReason });
    await setAt(r, { createdAt: at(days), closedAt: at(days, answered ?? 200), heldAt: status === "collected" ? at(days, answered) : null });
  };
  await add(x, x.branch._id, "collected", 2, { answered: 10 });
  await add(x, x.branch._id, "collected", 3, { answered: 30, bloodGroup: "A-" });
  await add(x, north._id, "not_provided", 4, { answered: 20, closedReason: "no_stock" });
  await add(x, north._id, "not_answered", 5, { closedReason: "bank_did_not_answer" });
  await add(x, x.branch._id, "cancelled", 40);
  await add(other, other.branch._id, "collected", 1, { answered: 1 });
  await b.stock(x.user, x.orgId, x.branch._id, { units: 6 });
  await b.stock(x.user, x.orgId, north._id, { units: 2 });

  const report = async (who, q = "") => {
    const r = await h.call(who, "GET", W(x.orgId, `/blood-requests/report${q}`));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.report;
  };
  const all = await report(x.user);
  assert.equal(all.days, 30);
  const { groups, notProvidedReasons, ...n } = all.requests;
  assert.deepEqual(n, { received: 4, open: 0, collected: 2, notProvided: 1, notAnswered: 1, notCollected: 0, cancelled: 0, medianAnswerMinutes: 20 });
  assert.deepEqual(groups, [{ key: "O+", n: 3 }, { key: "A-", n: 1 }]);
  assert.deepEqual(notProvidedReasons, [{ key: "no_stock", n: 1 }]);
  assert.deepEqual(all.bags, { received: 8, issued: 0, discarded: 0, expired: 0 });
  assert.equal((await report(x.user, "?days=90")).requests.received, 5);
  assert.equal((await report(x.user, "?days=5000")).days, 30);
  assert.equal((await report(x.user, `?branchId=${north._id}`)).requests.received, 2);

  // A manager of one branch sees that branch only; other staff and strangers nothing.
  const manager = await b.member(x.orgId, "manager", [north._id]);
  assert.equal((await report(manager)).requests.received, 2);
  assert.equal((await report(manager)).bags.received, 2);
  const status = async (who, orgId, q = "") => (await h.call(who, "GET", W(orgId, `/blood-requests/report${q}`))).status;
  assert.equal(await status(manager, x.orgId, `?branchId=${x.branch._id}`), 403);
  assert.equal(await status(await b.member(x.orgId, "front_desk"), x.orgId), 403);
  assert.equal(await status(other.user, x.orgId), 404);
  assert.equal(await status(x.user, x.orgId, "?branchId=nonsense"), 404);
});

test("the dashboard says which branch is paused and by whom", async (t) => {
  if (h.skip(t)) return;
  const x = await h.approvedOrg(await h.makeAdmin());
  const view = async () => (await h.call(x.user, "GET", W(x.orgId, "/dashboard"))).body.dashboard;
  assert.equal((await view()).branches[0].pausedBy, "");
  assert.equal((await h.call(x.user, "POST", W(x.orgId, `/branches/${x.branch._id}/pause`), { reason: "Power cut" })).status, 200);
  let d = await view();
  assert.equal(d.branches[0].pausedBy, "owner");
  assert.deepEqual(d.alerts.find((a) => a.code === "BRANCH_PAUSED"), { code: "BRANCH_PAUSED", severity: "warning", branchId: String(x.branch._id), data: { by: "owner" } });
  assert.equal((await h.call(x.user, "POST", W(x.orgId, `/branches/${x.branch._id}/resume`))).status, 200);
  d = await view();
  assert.ok(!d.alerts.some((a) => a.code === "BRANCH_PAUSED"));
});
