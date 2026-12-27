// F10 integrated check on a real MongoDB: one blood bank from approval to a handed-over
// request, across the features: team invitation, stock, public search by blood
// group, the request lifecycle, dashboard, and the admin oversight report.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bbjourney" });
const b = require("./helpers/bloodBank")(h);

const W = (orgId, rest = "") => `/organizations/workspace/${orgId}${rest}`;

test("approved blood bank: invite, stock, found by group, held, handed over, reported", async (t) => {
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

  // A seeker finds it by blood group and asks for two bags.
  require("../utils/ttlCache").clear();
  r = await h.call(null, "GET", "/forms/bloodbanks?limit=30&bloodGroup=B-&minLevel=medium");
  const found = r.body.data.find((x) => String(x._id) === String(listing._id));
  assert.ok(found, "found by blood group");
  assert.equal(found.stock.find((s) => s.bloodGroup === "B-").level, "medium");
  const seeker = await h.makeUser({ name: "Sana Seeker" });
  const post = (who, url, body = {}) => h.call(who, "POST", url, body, { "idempotency-key": b.key() });
  r = await post(seeker, "/blood-requests", { branchId: String(found.branchId || branch._id), bloodGroup: "B-", component: "red_cells", units: 2, urgency: "urgent", contactPhone: "0300 1234567", hospital: "Mayo Hospital", consent: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.request.id;

  // The desk holds the bags and marks them ready; the owner hands them over for the code.
  const step = (who, name, body) => post(who, W(orgId, `/blood-requests/${id}/${name}`), body);
  for (const [who, name, body] of [[desk, "hold", {}], [desk, "ready", {}]]) {
    r = await step(who, name, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const code = (await h.call(seeker, "GET", `/blood-requests/${id}`)).body.request.code;
  r = await step(owner, "handover", { code });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // The seeker sees it collected. The bank throws one bag away.
  r = await b.post(owner, orgId, `/batches/${batchId}/discard`, { units: 1, reason: "damaged" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(seeker, "GET", `/blood-requests/${id}`);
  assert.equal(r.body.request.status, "collected");

  // The admin oversight report counts it.
  r = await h.call(admin, "GET", "/admin/organization-oversight/report");
  const row = r.body.report.rows.find((x) => x.id === orgId);
  assert.equal(row.collected, 1);
  assert.deepEqual([row.unitsReceived, row.unitsIssued, row.unitsDiscarded], [5, 2, 1]);
  r = await h.call(admin, "GET", `/admin/organization-oversight/${orgId}`);
  assert.equal(r.body.team.length, 2);
  assert.equal(r.body.branches[0].unitsByGroup["B-"], 2);
  assert.equal(r.body.branches[0].stock.find((s) => s.bloodGroup === "B-").level, "low");
  const feed = r.body.activity.map((a) => a.type);
  for (const type of ["member_joined", "blood_received", "blood_request_received", "blood_request_held", "blood_request_collected"]) assert.ok(feed.includes(type), type);
});
