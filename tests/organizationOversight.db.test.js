// F9 admin oversight on a real MongoDB: the list with flags, one organization in full
// (audited), reservations across organizations without phone numbers, the period report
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
  let r = await h.call(seeker, "POST", "/reservations", { bankId: String(a.listing._id), bloodGroup: "O+", units: 1 });
  const resId = r.body.reservation.id;
  await h.M.Reservation.collection.updateOne({ _id: new mongoose.Types.ObjectId(resId) }, { $set: { createdAt: new Date(Date.now() - 3 * 3600e3) } });

  r = await h.call(admin, "GET", O());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rowA = r.body.items.find((x) => x.id === a.orgId);
  assert.ok(rowA.flags.some((f) => f.code === "SLOW_ANSWERS"));
  assert.ok(rowA.flags.some((f) => f.code === "LICENCE_EXPIRING"));
  assert.equal(rowA.pending, 1);
  assert.ok(rowA.ownerName);
  assert.equal(r.body.items[0].id, a.orgId, "most urgent first");
  assert.ok(r.body.totals.slowReservations >= 1);
  r = await h.call(admin, "GET", O("?flag=SLOW_ANSWERS"));
  assert.ok(r.body.items.every((x) => x.flags.some((f) => f.code === "SLOW_ANSWERS")));
  assert.ok(!r.body.items.some((x) => x.id === b.orgId));

  h.audits.length = 0;
  r = await h.call(admin, "GET", O(`/${a.orgId}`));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.branches.length, 1);
  assert.equal(r.body.branches[0].listed, true);
  assert.equal(r.body.team[0].role, "owner");
  assert.ok(r.body.activity.some((x) => x.type === "reservation_received"));
  assert.equal(r.body.reservations30d.byStatus.pending, 1);
  assert.ok(h.audits.some((x) => /Opened the oversight page/.test(x.action)), "opening it is audited");
  r = await h.call(admin, "GET", O("/not-an-id"));
  assert.equal(r.status, 404);

  // Reservations across organizations: no phone numbers.
  r = await h.call(admin, "GET", O(`/reservations?orgId=${a.orgId}`));
  assert.equal(r.body.items.length, 1);
  assert.equal(r.body.items[0].requesterPhone, undefined);
  assert.equal(r.body.items[0].requesterName, "Sana Seeker");

  // People without admin access can't see it.
  r = await h.call(seeker, "GET", O());
  assert.equal(r.status, 401);
});

test("period report and CSV export", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, branch, listing } = await h.approvedOrg(admin);
  const seeker = await h.makeUser();
  const batchId = await b.stock(user, orgId, branch._id, { bloodGroup: "A+", units: 4 });
  await b.post(user, orgId, `/batches/${batchId}/discard`, { units: 2, reason: "damaged" });
  let r = await h.call(seeker, "POST", "/reservations", { bankId: String(listing._id), bloodGroup: "A+", units: 2 });
  const id = r.body.reservation.id;
  await h.call(user, "POST", W(orgId, `/reservations/${id}/confirm`), {});
  await h.call(user, "POST", W(orgId, `/reservations/${id}/fulfil`), {});
  r = await h.call(seeker, "POST", "/reservations", { bankId: String(listing._id), bloodGroup: "B+", units: 1 });
  await h.call(user, "POST", W(orgId, `/reservations/${r.body.reservation.id}/decline`), { reason: "no_stock" });

  r = await h.call(admin, "GET", O("/report"));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = r.body.report.rows.find((x) => x.id === orgId);
  assert.equal(row.reservations, 2);
  assert.equal(row.fulfilled, 1);
  assert.equal(row.declined, 1);
  assert.equal(row.unitsReceived, 4);
  assert.equal(row.unitsDiscarded, 2);
  assert.ok(r.body.report.totals.declineReasons.no_stock >= 1);
  assert.ok(row.medianAnswerMinutes !== null);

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
