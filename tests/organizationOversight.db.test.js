// F9 admin oversight on a real MongoDB: the list with flags, one organization in full
// (audited), blood requests across organizations without who asked, the period report
// and its CSV, and who may see it.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const h = require("./helpers/orgHarness")({ dbName: "orgoversight" });
const b = require("./helpers/bloodBank")(h);

const O = (rest = "") => `/admin/organization-oversight${rest}`;
const W = (orgId, rest = "") => `/organizations/workspace/${orgId}${rest}`;

test("oversight list flags what needs attention; detail is complete and audited", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const a = await h.approvedOrg(admin, { licence: { expiryDate: h.day(12) } });
  const b = await h.approvedOrg(admin);
  const seeker = await h.makeUser({ name: "Sana Seeker" });
  await h.bloodRequest(a, seeker, { contactName: "Sana Seeker", contactPhone: "0300 1234567" });
  await h.M.BloodRequest.collection.updateOne({ organizationId: a.org._id }, { $set: { createdAt: new Date(Date.now() - 3 * 3600e3) } });
  // Waiting for the person's reply is not the bank being slow.
  await h.bloodRequest(b, seeker, { status: "needs_info" });
  await h.M.BloodRequest.collection.updateOne({ organizationId: b.org._id }, { $set: { createdAt: new Date(Date.now() - 3 * 3600e3) } });

  let r = await h.call(admin, "GET", O());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rowA = r.body.items.find((x) => x.id === a.orgId);
  assert.ok(rowA.flags.some((f) => f.code === "SLOW_ANSWERS"));
  assert.ok(rowA.flags.some((f) => f.code === "LICENCE_EXPIRING"));
  assert.equal(rowA.pending, 1);
  assert.ok(rowA.ownerName);
  assert.equal(r.body.items[0].id, a.orgId, "most urgent first");
  assert.ok(r.body.totals.slowRequests >= 1);
  r = await h.call(admin, "GET", O("?flag=SLOW_ANSWERS"));
  assert.ok(r.body.items.every((x) => x.flags.some((f) => f.code === "SLOW_ANSWERS")));
  assert.ok(!r.body.items.some((x) => x.id === b.orgId));

  h.audits.length = 0;
  r = await h.call(admin, "GET", O(`/${a.orgId}`));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.branches.length, 1);
  assert.equal(r.body.branches[0].listed, true);
  assert.equal(r.body.team[0].role, "owner");
  assert.equal(r.body.bloodRequests30d.byStatus.sent, 1);
  assert.ok(h.audits.some((x) => /Opened the oversight page/.test(x.action)), "opening it is audited");
  r = await h.call(admin, "GET", O("/not-an-id"));
  assert.equal(r.status, 404);

  // Requests across organizations: what was asked, never who asked.
  r = await h.call(admin, "GET", O(`/blood-requests?orgId=${a.orgId}`));
  assert.equal(r.body.items.length, 1);
  assert.deepEqual([r.body.items[0].status, r.body.items[0].units, r.body.items[0].answerMinutes], ["sent", 2, null]);
  assert.ok(!/Sana|0300/.test(JSON.stringify(r.body)));
  assert.equal((await h.call(admin, "GET", O("/blood-requests?status=collected"))).body.items.length, 0);

  // People without admin access can't see it.
  r = await h.call(seeker, "GET", O());
  assert.equal(r.status, 401);
});

test("period report and CSV export", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await h.approvedOrg(admin);
  const { user, orgId, branch } = s;
  const seeker = await h.makeUser();
  const batchId = await b.stock(user, orgId, branch._id, { bloodGroup: "A+", units: 4 });
  await b.post(user, orgId, `/batches/${batchId}/discard`, { units: 2, reason: "damaged" });
  const ago = (min) => new Date(Date.now() - min * 60e3);
  const closed = { open: false, closedAt: ago(0) };
  const past = async (minutes, over) => {
    const doc = await h.bloodRequest(s, seeker, over);
    await h.M.BloodRequest.collection.updateOne({ _id: doc._id }, { $set: { createdAt: ago(minutes) } });
  };
  await past(60, { ...closed, status: "collected", heldAt: ago(50) }); // answered in 10 minutes
  await past(60, { ...closed, status: "not_collected", heldAt: ago(30) }); // in 30
  await past(60, { ...closed, status: "not_provided", closedReason: "no_stock" }); // in 60
  await past(60, { ...closed, status: "not_provided", closedReason: "bank_unavailable" }); // nobody answered
  await past(60, { ...closed, status: "not_answered", closedReason: "bank_did_not_answer" });

  let r = await h.call(admin, "GET", O("/report"));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = r.body.report.rows.find((x) => x.id === orgId);
  assert.deepEqual([row.requests, row.answered, row.collected, row.notProvided, row.notAnswered, row.notCollected, row.cancelled], [5, 3, 1, 2, 1, 1, 0]);
  assert.equal(row.medianAnswerMinutes, 30);
  assert.equal(row.unitsReceived, 4);
  assert.equal(row.unitsDiscarded, 2);
  assert.ok(r.body.report.totals.notProvidedReasons.no_stock >= 1);

  r = await h.call(admin, "GET", O(`/report?from=${h.day(5)}&to=${h.day(1)}`));
  assert.equal(r.status, 400);
  r = await h.call(admin, "GET", O(`/report?from=${h.day(-400)}&to=${h.day(0)}`));
  assert.equal(r.status, 400, "at most a year");

  const res = await fetch(`${h.base}${O("/report.csv")}`, { headers: { "x-test-admin": String(admin._id) } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/csv/);
  const csv = await res.text();
  assert.match(csv.split("\n")[0], /^Organization,Province,Status/);

  const { reportCsv } = require("../services/organizations/oversight");
  const out = reportCsv({ rows: [{ name: "=HYPERLINK(1)", province: "Punjab, PK" }] });
  assert.match(out, /^Organization/);
  assert.ok(out.includes("'=HYPERLINK(1)"), "formula-like cells are neutralised");
  assert.ok(out.includes('"Punjab, PK"'));
});
