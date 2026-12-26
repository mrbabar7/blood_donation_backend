// Time limits of the new Blood Bank: platform defaults and ranges, a bank's and a branch's
// own values, and requests that keep the limits they were sent with.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bloodsettings", replicaSet: true });
const b = require("./helpers/bloodBank")(h);

const url = (orgId, branchId) => `/organizations/workspace/${orgId}/blood-requests/settings${branchId ? `?branchId=${branchId}` : ""}`;
const value = (r, k) => r.body.settings.find((s) => s.key === k);
const audits = [];

test("a branch's value wins over the bank's, the bank's over the platform's, always inside the range", async (t) => {
  if (h.skip(t)) return;
  const settings = require("../services/bloodBank/settings");
  settings.setAuditWriter(async (a) => audits.push(a));
  const { user, orgId, org, branch } = await h.approvedOrg(await h.makeAdmin());
  const second = await b.secondBranch(org, branch);
  const put = (values, branchId, who = user) => h.call(who, "PUT", url(orgId, branchId), { values });
  const now = async (id) => (await settings.forBranch(org._id, id)).holdMinutes;

  let r = await h.call(user, "GET", url(orgId));
  assert.deepEqual([value(r, "holdMinutes").value, value(r, "holdMinutes").own, r.body.canEdit], [360, null, true]);
  assert.ok(!value(r, "openPerPerson"), "only the platform sets this");

  assert.equal((await put({ holdMinutes: 240 })).status, 200);
  assert.equal((await put({ holdMinutes: 120 }, second._id)).status, 200);
  assert.deepEqual([await now(branch._id), await now(second._id)], [240, 120]);
  assert.equal((await put({ holdMinutes: null }, second._id)).status, 200);
  assert.equal(await now(second._id), 240, "back to the bank's value");

  for (const bad of [{ holdMinutes: 5 }, { holdMinutes: 1e6 }, { holdMinutes: 60.5 }, { holdMinutes: "60" }, { openPerPerson: 9 }, { nonsense: 1 }, { "a.b": 1 }]) {
    assert.equal((await put(bad)).status, 400, JSON.stringify(bad));
  }
  assert.ok((await put({ maxHoldMinutes: 60 })).body.errors.holdMinutes, "usual hold longer than the longest");
  assert.ok((await put({ urgentAlertMinutes: 120 })).body.errors.urgentAlertMinutes);
  assert.equal(await now(branch._id), 240, "a refused change saved nothing");

  // The platform narrows the range: what a bank chose before follows it.
  const admin = await h.makeAdmin("platform_admin");
  r = await h.call(admin, "PUT", "/admin/blood-bank/settings", { settings: { holdMinutes: { value: 180, min: 60, max: 200 } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await now(branch._id), 200);
  assert.equal(audits.length, 1);
  for (const bad of [{ holdMinutes: { value: 300 } }, { holdMinutes: { min: 500 } }, { holdMinutes: { max: 99999 } }, { nonsense: { value: 1 } }, { openPerPerson: { min: 0 } }, { urgentAlertMinutes: { value: 200 } }]) {
    assert.equal((await h.call(admin, "PUT", "/admin/blood-bank/settings", { settings: bad })).status, 400, JSON.stringify(bad));
  }
});

test("only an owner or manager changes a bank's times, at their own branches", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, org, branch } = await h.approvedOrg(await h.makeAdmin());
  const second = await b.secondBranch(org, branch);
  const local = await b.member(orgId, "manager", [second._id]);
  const desk = await b.member(orgId, "front_desk");
  const put = (who, branchId) => h.call(who, "PUT", url(orgId, branchId), { values: { graceMinutes: 10 } });
  assert.equal((await put(local, second._id)).status, 200);
  assert.equal((await put(local)).status, 403, "not for the whole bank");
  assert.equal((await put(local, branch._id)).status, 403);
  assert.equal((await put(desk, branch._id)).status, 403);
  assert.equal((await put(await h.makeUser())).status, 404);
  assert.equal((await h.call(desk, "GET", url(orgId, branch._id))).body.canEdit, false);
  assert.equal((await h.call(await h.makeAdmin("support_agent"), "GET", "/admin/blood-bank/settings")).status, 403);
  assert.equal((await h.call(user, "GET", "/admin/blood-bank/settings")).status, 401);
  const other = await h.approvedOrg(await h.makeAdmin());
  assert.equal((await h.call(user, "GET", url(orgId, other.branch._id))).status, 404);
});

test("a request keeps the times it was sent with", async (t) => {
  if (h.skip(t)) return;
  const { user, orgId, branch } = await h.approvedOrg(await h.makeAdmin());
  const requests = require("../services/bloodBank/requests");
  const Request = require("../models/bloodBankRequestModel");
  const body = { branchId: String(branch._id), bloodGroup: "O+", component: "red_cells", units: 1, urgency: "urgent", contactPhone: "0300 1234567", consent: true };
  const now = Date.now();
  const first = (await requests.create(await h.makeUser(), body, { key: b.key(), now })).request.id;
  await h.call(user, "PUT", url(orgId), { values: { urgentCloseMinutes: 45 } });
  const second = (await requests.create(await h.makeUser(), body, { key: b.key(), now })).request.id;
  const due = async (id) => (+(await Request.findById(id).lean()).dueAt - now) / 60e3;
  assert.deepEqual([await due(first), await due(second)], [120, 45]);
});
