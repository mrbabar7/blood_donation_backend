// F10 integrated check on a real MongoDB: one blood bank from approval to a handed-over
// reservation, across the features: team invitation, stock, public search by blood
// group, reservation lifecycle, dashboard, and the admin oversight report.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bbjourney" });
const b = require("./helpers/bloodBank")(h);

const W = (orgId, rest = "") => `/organizations/workspace/${orgId}${rest}`;

test("approved blood bank: invite, stock, found by group, reserved, handed over, reported", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user: owner, orgId, branch, listing } = await h.approvedOrg(admin);

  // Owner invites a front desk member, who accepts.
  const desk = await h.makeUser({ name: "Desk Person" });
  let r = await h.call(owner, "POST", W(orgId, "/team/invitations"), { contact: desk.email, role: "front_desk" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await h.call(desk, "GET", "/organizations/invitations");
  r = await h.call(desk, "POST", `/organizations/invitations/${r.body.invitations[0].id}/accept`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // Stock: 5 units of B- red cells. The public level follows.
  const batchId = await b.stock(owner, orgId, branch._id, { bloodGroup: "B-", units: 5 });

  // A seeker finds it by blood group and reserves.
  require("../utils/ttlCache").clear();
  r = await h.call(null, "GET", "/forms/bloodbanks?limit=30&bloodGroup=B-&minLevel=medium");
  const found = r.body.data.find((x) => String(x._id) === String(listing._id));
  assert.ok(found, "found by blood group");
  assert.equal(found.stock.find((s) => s.bloodGroup === "B-").level, "medium");
  const seeker = await h.makeUser({ name: "Sana Seeker" });
  r = await h.call(seeker, "POST", "/reservations", { bankId: String(found._id), bloodGroup: "B-", units: 2, note: "Mayo Hospital" });
  assert.equal(r.status, 201);
  const resId = r.body.reservation.id;

  // The desk sees it on the dashboard and confirms; the owner hands it over.
  r = await h.call(desk, "GET", W(orgId, "/dashboard"));
  assert.equal(r.body.dashboard.reservations.pending, 1);
  r = await h.call(desk, "POST", W(orgId, `/reservations/${resId}/confirm`), { holdHours: 6 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(owner, "POST", W(orgId, `/reservations/${resId}/fulfil`), {});
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // The seeker sees it collected. The bank throws one bag away.
  r = await b.post(owner, orgId, `/batches/${batchId}/discard`, { units: 1, reason: "damaged" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(seeker, "GET", "/reservations/mine");
  assert.equal(r.body.reservations[0].status, "fulfilled");

  // The admin oversight report counts it.
  r = await h.call(admin, "GET", "/admin/organization-oversight/report");
  const row = r.body.report.rows.find((x) => x.id === orgId);
  assert.equal(row.fulfilled, 1);
  assert.deepEqual([row.unitsReceived, row.unitsDiscarded], [5, 1]);
  r = await h.call(admin, "GET", `/admin/organization-oversight/${orgId}`);
  assert.equal(r.body.team.length, 2);
  assert.equal(r.body.branches[0].unitsByGroup["B-"], 4);
  assert.equal(r.body.branches[0].stock.find((s) => s.bloodGroup === "B-").level, "low");
  const feed = r.body.activity.map((a) => a.type);
  for (const type of ["member_joined", "blood_received", "reservation_received", "reservation_confirmed", "reservation_fulfilled"]) assert.ok(feed.includes(type), type);
});
