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

test("the Blood Banks pages: licences, stock and activity of every branch", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const soon = await h.approvedOrg(admin, { licence: { expiryDate: h.day(5) } });
  const later = await h.approvedOrg(admin);
  const get = async (rest) => {
    const r = await h.call(admin, "GET", O(rest));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const of = (body, s) => body.items.find((x) => x.bank.id === s.orgId);

  let page = await get("/licences");
  assert.ok(page.items.indexOf(of(page, soon)) < page.items.indexOf(of(page, later)), "the licence that ends first is on top");
  assert.deepEqual([of(page, soon).daysLeft, of(page, soon).state, of(page, soon).renewal, of(page, later).state], [5, "expiring", null, "valid"]);
  const renewal = await h.call(soon.user, "POST", W(soon.orgId, "/requests/licence-renewal"), {});
  assert.equal(renewal.status, 201, JSON.stringify(renewal.body));
  page = await get("/licences?state=renewal");
  assert.ok(of(page, soon).renewal.id);
  assert.equal(of(page, later), undefined);

  await b.stock(later.user, later.orgId, later.branch._id, { units: 6, expiresOn: h.day(2) });
  page = await get("/stock");
  assert.deepEqual([of(page, later).free, of(page, later).expiring, of(page, later).byGroup["O+"]], [6, 6, 6]);
  assert.deepEqual(of(page, later).issues, ["expiring"]);
  assert.deepEqual(of(page, soon).issues, ["never_set"]);
  assert.equal(of(await get("/stock?issue=never_set"), later), undefined);

  await h.M.Activity.create({ organizationId: later.org._id, branchId: later.branch._id, type: "branch_updated", data: { phone: "0300 1234567", name: "Main" }, actorType: "user", actorName: "Ali" });
  page = await get(`/activity?orgId=${later.orgId}`);
  const row = page.items.find((x) => x.type === "branch_updated");
  assert.deepEqual([row.bank.id, row.branchName, row.actorName, row.organizationId], [later.orgId, later.branch.name, "Ali", undefined]);
  assert.equal((await get(`/activity?orgId=${"0".repeat(24)}`)).items.length, 0);
  for (const rest of ["/licences", "/stock", "/activity"]) assert.equal((await h.call(soon.user, "GET", O(rest))).status, 401);
});

test("the queue and its counts can be limited to blood banks", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  await h.submittedApp();
  await h.submittedApp({ type: "hospital" });
  const queue = async (type) => (await h.call(admin, "GET", `/admin/organization-applications?tab=new&limit=100&type=${type}`)).body;
  const [banks, others, all] = [await queue("bloodbank"), await queue("ambulance,hospital"), await queue("")];
  assert.ok(banks.items.length && banks.items.every((x) => x.type === "bloodbank"));
  assert.ok(others.items.length && others.items.every((x) => x.type !== "bloodbank"));
  assert.equal(banks.counts.new, banks.total);
  assert.equal(others.counts.new, others.total);
  assert.equal(all.counts.new, banks.total + others.total);
});
