// F3 provider dashboard on a real MongoDB: what each member sees, branch limits, the
// attention list, and the activity feed fed by reservations, stock and decisions.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "orgdashboard" });

const D = (orgId, q = "") => `/organizations/workspace/${orgId}/dashboard${q}`;

test("the owner sees standing, branches, stock, team and what needs attention", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, branch, listing } = await h.approvedOrg(admin, { licence: { expiryDate: h.day(10) } });
  const r = await h.call(user, "GET", D(orgId));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.dashboard;
  assert.equal(d.organization.status, "verified");
  assert.equal(d.you.role, "owner");
  assert.equal(d.branches.length, 1);
  assert.equal(d.branches[0].id, String(branch._id));
  assert.equal(d.branches[0].listed, true);
  assert.equal(d.branches[0].stock.length, 8);
  assert.equal(d.branches[0].licence.daysLeft, 10);
  assert.deepEqual(d.team, { total: 1, byRole: { owner: 1 } });
  const codes = d.alerts.map((a) => a.code);
  assert.equal(codes[0], "LICENCE_EXPIRING", "critical first");
  assert.equal(d.alerts[0].severity, "critical");
  assert.ok(codes.includes("STOCK_NEVER_SET"));
  assert.ok(codes.includes("NO_TEAM"));
  assert.ok(d.activity.some((a) => a.type === "organization_approved" && a.actorName === ""), "reviewers stay anonymous");
  assert.ok(listing);
});

test("reservations and stock changes reach the dashboard and the feed", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, listing } = await h.approvedOrg(admin);
  const seeker = await h.makeUser({ name: "Sana Seeker" });

  let r = await h.call(seeker, "POST", "/reservations", { bankId: String(listing._id), bloodGroup: "B+", units: 2 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const resId = r.body.reservation._id;
  let d = (await h.call(user, "GET", D(orgId))).body.dashboard;
  assert.equal(d.reservations.pending, 1);
  assert.equal(d.reservations.waiting[0].requesterName, "Sana Seeker");
  assert.equal(d.reservations.waiting[0].requesterPhone, undefined, "no phone numbers on the dashboard");
  assert.ok(d.alerts.some((a) => a.code === "RESERVATIONS_PENDING"));

  // Waiting more than two hours turns critical.
  await h.M.Reservation.collection.updateOne({ _id: new (require("mongoose").Types.ObjectId)(resId) }, { $set: { createdAt: new Date(Date.now() - 3 * 3600e3) } });
  d = (await h.call(user, "GET", D(orgId))).body.dashboard;
  const waiting = d.alerts.find((a) => a.code === "RESERVATIONS_WAITING");
  assert.equal(waiting.severity, "critical");

  r = await h.call(user, "POST", `/organizations/workspace/${orgId}/reservations/${resId}/confirm`, { confirmAnyway: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(user, "PUT", `/organizations/workspace/${orgId}/inventory/levels`, { branchId: String(listing.branchId), stock: [{ bloodGroup: "O-", level: "none" }, { bloodGroup: "A+", level: "high" }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  d = (await h.call(user, "GET", D(orgId))).body.dashboard;
  assert.equal(d.reservations.pending, 0);
  assert.equal(d.reservations.confirmedToday, 1);
  assert.ok(d.branches[0].stockUpdatedAt);
  assert.equal(d.branches[0].stock.find((s) => s.bloodGroup === "A+").level, "high");
  const codes = d.alerts.map((a) => a.code);
  assert.ok(!codes.includes("STOCK_NEVER_SET"));
  const low = d.alerts.find((a) => a.code === "STOCK_LOW");
  assert.ok(low.data.empty.includes("O-"));
  const types = d.activity.map((a) => a.type);
  assert.deepEqual(types.slice(0, 3), ["stock_updated", "reservation_confirmed", "reservation_received"]);
  assert.equal(d.activity[1].actorName, user.name);

  // The full feed pages backwards.
  const page1 = await h.call(user, "GET", `/organizations/workspace/${orgId}/activity?limit=2`);
  assert.equal(page1.body.items.length, 2);
  assert.equal(page1.body.hasMore, true);
  const page2 = await h.call(user, "GET", `/organizations/workspace/${orgId}/activity?limit=2&before=${page1.body.items[1].id}`);
  assert.equal(page2.body.items[0].type, "reservation_received");
});

test("members see only their role's sections and branches; strangers see nothing", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { orgId, branch, org } = await h.approvedOrg(admin);
  const stranger = await h.makeUser();
  assert.equal((await h.call(stranger, "GET", D(orgId))).status, 404);

  const desk = await h.makeUser();
  await h.M.Membership.create({ organizationId: org._id, userId: desk._id, role: "front_desk", status: "active", branchIds: [branch._id] });
  let r = await h.call(desk, "GET", D(orgId));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.dashboard.you.role, "front_desk");
  assert.ok(r.body.dashboard.reservations);
  assert.ok(!r.body.dashboard.alerts.some((a) => a.code === "NO_TEAM"), "only the owner is nudged to add staff");

  // A branch the member doesn't work at.
  const other = await h.makeUser();
  const elsewhere = new (require("mongoose").Types.ObjectId)();
  await h.M.Membership.create({ organizationId: org._id, userId: other._id, role: "inventory_officer", status: "active", branchIds: [elsewhere] });
  r = await h.call(other, "GET", D(orgId));
  assert.equal(r.status, 200);
  assert.equal(r.body.dashboard.branches.length, 0, "no branches outside their assignment");
  assert.equal(r.body.dashboard.reservations.pending, 0);
  r = await h.call(other, "GET", D(orgId, `?branchId=${branch._id}`));
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "NOT_YOUR_BRANCH");
});

test("a suspended organization's dashboard leads with the suspension and the feed records it", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, app } = await h.approvedOrg(admin);
  const other = await h.makeAdmin();
  const r = await h.call(other, "POST", h.A(app.id, "/suspend"), { reason: "Complaint under investigation by the team" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = (await h.call(user, "GET", D(orgId))).body.dashboard;
  assert.equal(d.organization.status, "suspended");
  assert.equal(d.alerts[0].code, "SUSPENDED");
  assert.equal(d.branches[0].listed, false);
  assert.ok(!d.alerts.some((a) => a.code.startsWith("STOCK_")), "no stock nagging while suspended");
  assert.equal(d.activity[0].type, "organization_suspended");
  assert.equal(d.activity[0].data.reason, "admin");
});
