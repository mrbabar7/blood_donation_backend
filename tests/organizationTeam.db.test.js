// F4 staff management on a real MongoDB: invitations, who may give which role, branch
// limits, changing and removing members, leaving, and what each role can then do.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "orgteam" });

const W = (orgId, rest = "") => `/organizations/workspace/${orgId}${rest}`;

async function invite(by, orgId, who, role, branchIds) {
  return h.call(by, "POST", W(orgId, "/team/invitations"), { contact: who.email, role, ...(branchIds ? { branchIds } : {}) });
}
async function join(by, orgId, role, branchIds) {
  const who = await h.makeUser();
  const r = await invite(by, orgId, who, role, branchIds);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const a = await h.call(who, "POST", `/organizations/invitations/${r.body.invitation.id}/accept`, {});
  assert.equal(a.status, 200, JSON.stringify(a.body));
  return who;
}
async function secondBranch(org, branch) {
  const b = branch;
  return h.M.Branch.create({
    organizationId: org._id, status: "active", isMain: false, name: "Gulberg branch", phone: b.phone,
    address: { ...b.address, fullAddress: "99 Main Boulevard", key: "" }, location: b.location,
    open24h: true, licence: { ...b.licence, number: `${b.licence.number}-G`, key: `${b.licence.key}g` }, dedupeActive: false,
  });
}

test("the owner invites a manager who accepts; roles are limited to what the inviter may give", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user: owner, orgId } = await h.approvedOrg(admin);
  const target = await h.makeUser({ name: "Maria Manager" });

  let r = await invite(owner, orgId, target, "owner");
  assert.equal(r.status, 403, "ownership never moves through an invitation");
  r = await invite(owner, orgId, target, "manager");
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const invId = r.body.invitation.id;
  assert.ok(h.notes.some((n) => String(n.userId) === String(target._id) && /invited you/.test(n.message)));
  r = await invite(owner, orgId, target, "front_desk");
  assert.equal(r.body.code, "ALREADY_INVITED");

  // Only the invitee answers it.
  const stranger = await h.makeUser();
  assert.equal((await h.call(stranger, "POST", `/organizations/invitations/${invId}/accept`, {})).status, 404);
  const mine = await h.call(target, "GET", "/organizations/invitations");
  assert.equal(mine.body.invitations.length, 1);
  assert.equal(mine.body.invitations[0].role, "manager");
  r = await h.call(target, "POST", `/organizations/invitations/${invId}/accept`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(target, "POST", `/organizations/invitations/${invId}/accept`, {});
  assert.equal(r.body.code, "NOT_OPEN", "accepting twice is refused");

  const team = (await h.call(owner, "GET", W(orgId, "/team"))).body;
  assert.deepEqual(team.members.map((m) => m.role), ["owner", "manager"]);
  assert.equal(team.members[1].email, target.email, "managers of the team see contact details");
  assert.equal(team.members[1].canEdit, true);
  r = await invite(owner, orgId, target, "front_desk");
  assert.equal(r.body.code, "ALREADY_MEMBER");

  // The manager can add staff, but not another manager, and sees the team.
  const officer = await h.makeUser();
  assert.equal((await invite(target, orgId, officer, "manager")).status, 403);
  assert.equal((await invite(target, orgId, officer, "inventory_officer")).status, 201);
  const asManager = (await h.call(target, "GET", W(orgId, "/team"))).body;
  assert.equal(asManager.members.find((m) => m.role === "owner").canEdit, false);
  assert.deepEqual(asManager.assignableRoles, ["inventory_officer", "front_desk"]);

  // Staff without staff.manage can't invite and don't see contact details.
  const desk = await join(owner, orgId, "front_desk");
  assert.equal((await invite(desk, orgId, await h.makeUser(), "front_desk")).status, 403);
  const asDesk = (await h.call(desk, "GET", W(orgId, "/team"))).body;
  assert.equal(asDesk.canManage, false);
  assert.equal(asDesk.members.find((m) => m.role === "manager").email, "");
  assert.deepEqual(asDesk.invitations, []);

  const feed = (await h.call(owner, "GET", W(orgId, "/activity?limit=50"))).body.items.map((a) => a.type);
  assert.ok(feed.includes("member_invited") && feed.includes("member_joined"));
});

test("a branch manager can only staff their own branches", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user: owner, orgId, org, branch } = await h.approvedOrg(admin);
  const other = await secondBranch(org, branch);
  const bm = await join(owner, orgId, "manager", [String(branch._id)]);

  const person = await h.makeUser();
  let r = await invite(bm, orgId, person, "front_desk");
  assert.equal(r.body.code, "NOT_YOUR_BRANCH", "can't give every branch");
  r = await invite(bm, orgId, person, "front_desk", [String(other._id)]);
  assert.equal(r.body.code, "NOT_YOUR_BRANCH");
  r = await invite(bm, orgId, person, "front_desk", ["nope"]);
  assert.equal(r.status, 400);
  r = await invite(bm, orgId, person, "front_desk", [String(branch._id)]);
  assert.equal(r.status, 201, JSON.stringify(r.body));

  // Staff at the other branch are outside this manager's reach.
  const there = await join(owner, orgId, "inventory_officer", [String(other._id)]);
  const team = (await h.call(bm, "GET", W(orgId, "/team"))).body;
  const row = team.members.find((m) => m.userId === String(there._id));
  assert.equal(row.canEdit, false);
  r = await h.call(bm, "DELETE", W(orgId, `/team/members/${row.id}`));
  assert.equal(r.status, 403);
  // And the dashboard shows them only their branch.
  const d = (await h.call(bm, "GET", W(orgId, "/dashboard"))).body.dashboard;
  assert.deepEqual(d.branches.map((b) => b.id), [String(branch._id)]);
});

test("changing roles, removing and leaving take effect at once", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user: owner, orgId } = await h.approvedOrg(admin);
  const desk = await join(owner, orgId, "front_desk");
  const team = (await h.call(owner, "GET", W(orgId, "/team"))).body;
  const deskRow = team.members.find((m) => m.userId === String(desk._id));
  const ownerRow = team.members.find((m) => m.role === "owner");

  let r = await h.call(owner, "PUT", W(orgId, `/team/members/${ownerRow.id}`), { role: "manager" });
  assert.equal(r.status, 403, "nobody changes their own role");
  r = await h.call(owner, "PUT", W(orgId, `/team/members/${deskRow.id}`), { role: "owner" });
  assert.equal(r.status, 403);
  r = await h.call(owner, "PUT", W(orgId, `/team/members/${deskRow.id}`), { role: "manager" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let ws = (await h.call(desk, "GET", "/organizations/workspace")).body.organizations[0];
  assert.equal(ws.role, "manager");
  assert.ok(ws.permissions.includes("staff.manage"));

  // The owner can't leave; a member can.
  r = await h.call(owner, "POST", W(orgId, "/leave"), {});
  assert.equal(r.body.code, "OWNER_CANNOT_LEAVE");
  const officer = await join(owner, orgId, "inventory_officer");
  r = await h.call(officer, "POST", W(orgId, "/leave"), {});
  assert.equal(r.status, 200);
  assert.equal((await h.call(officer, "GET", W(orgId, "/dashboard"))).status, 404);

  // Removed members lose access immediately, and can be invited back later.
  r = await h.call(owner, "DELETE", W(orgId, `/team/members/${deskRow.id}`));
  assert.equal(r.status, 200);
  assert.equal((await h.call(desk, "GET", W(orgId, "/dashboard"))).status, 404);
  r = await h.call(owner, "DELETE", W(orgId, `/team/members/${deskRow.id}`));
  assert.equal(r.status, 404);
  await join(owner, orgId, "front_desk").then(() => {});
  r = await invite(owner, orgId, desk, "inventory_officer");
  assert.equal(r.status, 201);
  r = await h.call(desk, "POST", `/organizations/invitations/${r.body.invitation.id}/accept`, {});
  assert.equal(r.status, 200);
  ws = (await h.call(desk, "GET", "/organizations/workspace")).body.organizations[0];
  assert.equal(ws.role, "inventory_officer");
});

test("expired, cancelled and declined invitations, suspended organizations and lost accounts", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user: owner, orgId, app } = await h.approvedOrg(admin);
  const a = await h.makeUser();
  const b = await h.makeUser();
  const c = await h.makeUser();

  let r = await invite(owner, orgId, a, "front_desk");
  await h.M.Invitation.updateOne({ _id: r.body.invitation.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  r = await h.call(a, "POST", `/organizations/invitations/${r.body.invitation.id}/accept`, {});
  assert.equal(r.status, 410);
  assert.equal((await h.call(a, "GET", "/organizations/invitations")).body.invitations.length, 0);
  assert.equal((await invite(owner, orgId, a, "front_desk")).status, 201, "a fresh invitation replaces an expired one");

  r = await invite(owner, orgId, b, "front_desk");
  const cancelled = await h.call(owner, "POST", W(orgId, `/team/invitations/${r.body.invitation.id}/cancel`), {});
  assert.equal(cancelled.body.invitation.status, "cancelled");
  assert.equal((await h.call(b, "POST", `/organizations/invitations/${r.body.invitation.id}/accept`, {})).body.code, "NOT_OPEN");

  r = await invite(owner, orgId, c, "front_desk");
  assert.equal((await h.call(c, "POST", `/organizations/invitations/${r.body.invitation.id}/decline`, {})).status, 200);

  // An account that is banned or deleted loses its pending invitations.
  await require("../services/organizations/members").handleMemberLost(a._id, "banned");
  assert.equal(await h.M.Invitation.countDocuments({ targetUserId: a._id, status: "pending" }), 0);

  // No new staff while suspended.
  const other = await h.makeAdmin();
  await h.call(other, "POST", h.A(app.id, "/suspend"), { reason: "Complaint under investigation by the team" });
  r = await invite(owner, orgId, await h.makeUser(), "front_desk");
  assert.equal(r.status, 423);
});
