// F10 integrated check on a real MongoDB: one blood bank from approval to a handed-over
// reservation, across the features: team invitation, inventory, public search by blood
// group, reservation lifecycle, dashboard, and the admin oversight report.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bbjourney" });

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
  r = await h.call(owner, "POST", W(orgId, "/inventory/lots"), { branchId: String(branch._id), bloodGroup: "B-", component: "red_cells", units: 5, collectedOn: h.day(-1), expiresOn: h.day(30) });
  assert.equal(r.status, 201);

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

  // The desk sees it on the dashboard and confirms; the owner hands it over from stock.
  r = await h.call(desk, "GET", W(orgId, "/dashboard"));
  assert.equal(r.body.dashboard.reservations.pending, 1);
  r = await h.call(desk, "POST", W(orgId, `/reservations/${resId}/confirm`), { holdHours: 6 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(owner, "POST", W(orgId, `/reservations/${resId}/fulfil`), { issueFromStock: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // Stock and public level fell; the seeker sees it collected.
  r = await h.call(owner, "GET", W(orgId, "/inventory"));
  assert.equal(r.body.branches[0].counts.find((c) => c.bloodGroup === "B-").byComponent.red_cells, 3);
  assert.equal(r.body.branches[0].counts.find((c) => c.bloodGroup === "B-").level, "low");
  r = await h.call(seeker, "GET", "/reservations/mine");
  assert.equal(r.body.reservations[0].status, "fulfilled");

  // The admin oversight report counts it.
  r = await h.call(admin, "GET", "/admin/organization-oversight/report");
  const row = r.body.report.rows.find((x) => x.id === orgId);
  assert.equal(row.fulfilled, 1);
  assert.equal(row.unitsIssued, 2);
  r = await h.call(admin, "GET", `/admin/organization-oversight/${orgId}`);
  assert.equal(r.body.team.length, 2);
  const feed = r.body.activity.map((a) => a.type);
  for (const type of ["member_joined", "inventory_received", "reservation_received", "reservation_confirmed", "reservation_fulfilled"]) assert.ok(feed.includes(type), type);
});
