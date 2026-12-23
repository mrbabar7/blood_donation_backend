// Staff management for verified organizations (F4): invitations, roles, branch
// assignments, removal and leaving. Every rule is enforced here, on the server.
//
// Who may manage whom:
//   owner    invites, changes and removes managers and staff
//   manager  invites, changes and removes inventory officers and front desk staff, only
//            within the branches they work at themselves
//   nobody   invites an owner, changes the owner, or changes their own role
const mongoose = require("mongoose");
const Membership = require("../../models/organizationMembershipModel");
const Invitation = require("../../models/organizationInvitationModel");
const Branch = require("../../models/organizationBranchModel");
const User = require("../../models/userMode");
const members = require("./members");
const activity = require("./activity");
const { ApplicationError } = require("./applications");

const INVITE_DAYS = 7;
const MAX_MEMBERS = 50;
const MAX_PENDING = 20;
const isId = (x) => mongoose.isValidObjectId(x);
const nameOf = (u) => String((u && u.name) || "Someone");
const same = (a, b) => String(a) === String(b);

let notifyUser = (payload) => require("../../controllers/notificationController").createNotification(payload);
function setNotifier(fn) { notifyUser = fn; }

async function tell(userId, title, message, link, organizationId) {
  try {
    await notifyUser({ userId, title, message, link, category: "account", data: organizationId ? { organizationId: String(organizationId) } : {} });
  } catch (_) { /* best effort */ }
}

const orgName = (org) => (org && (org.tradingName || org.legalName)) || "your organization";

/** Roles `role` may give or take away in an organization of `type`. */
function manageableRoles(role, type = "bloodbank") {
  const staff = members.STAFF_ROLES[type] || members.STAFF_ROLES.bloodbank;
  if (role === "owner") return ["manager", ...staff];
  if (role === "manager") return [...staff];
  return [];
}

/**
 * Checks the branch list against the organization and the manager's own scope. Returns
 * ObjectIds; empty means every branch, which a branch-limited manager can't give.
 */
async function cleanBranches(org, actorMembership, branchIds) {
  const list = Array.isArray(branchIds) ? [...new Set(branchIds.map(String))] : [];
  if (list.some((b) => !isId(b))) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { branchIds: "Choose branches from the list." });
  const found = list.length ? await Branch.find({ _id: { $in: list }, organizationId: org._id, status: { $in: ["active", "under_review"] } }).select("_id").lean() : [];
  if (found.length !== list.length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { branchIds: "Choose branches from the list." });
  const mine = actorMembership.branchIds || [];
  if (mine.length) {
    if (!list.length) throw new ApplicationError(403, "NOT_YOUR_BRANCH", "You can only give access to the branches you work at.");
    if (list.some((b) => !mine.some((m) => same(m, b)))) throw new ApplicationError(403, "NOT_YOUR_BRANCH", "You can only give access to the branches you work at.");
  }
  return list.map((b) => new mongoose.Types.ObjectId(b));
}

/** True if a branch-limited manager covers every branch of the member. */
function withinScope(actorMembership, targetBranchIds) {
  const mine = actorMembership.branchIds || [];
  if (!mine.length) return true;
  const theirs = targetBranchIds || [];
  if (!theirs.length) return false;
  return theirs.every((b) => mine.some((m) => same(m, b)));
}

function expired(inv, now) {
  return inv.status === "pending" && new Date(inv.expiresAt).getTime() <= now;
}

function invitationView(inv, org, { now = Date.now() } = {}) {
  return {
    id: String(inv._id),
    organizationId: String(inv.organizationId),
    organizationName: orgName(org),
    targetName: inv.targetName,
    role: inv.role,
    branchIds: (inv.branchIds || []).map(String),
    status: expired(inv, now) ? "expired" : inv.status,
    invitedByName: inv.invitedByName,
    expiresAt: inv.expiresAt,
    createdAt: inv.createdAt,
  };
}

// ---- team list -------------------------------------------------------------------------

async function list(user, orgId, { now = Date.now() } = {}) {
  const { membership, org } = await members.requireOrgPermission(user._id, orgId, "org.view");
  const canManage = members.roleCan(membership.role, "staff.manage");
  const ms = await Membership.find({ organizationId: org._id, status: "active" }).sort({ createdAt: 1 }).lean();
  const users = await User.find({ _id: { $in: ms.map((m) => m.userId) } }).select("name email phone").lean();
  const roleOrder = { owner: 0, manager: 1, inventory_officer: 2, front_desk: 3, dispatcher: 2, driver: 3, coordinator: 2, reception: 3 };
  const can = manageableRoles(membership.role, org.type);
  const rows = ms
    .map((m) => {
      const u = users.find((x) => same(x._id, m.userId)) || {};
      const you = same(m.userId, user._id);
      return {
        id: String(m._id),
        userId: String(m.userId),
        name: u.name || "",
        // Contact details are for the people who manage the team.
        email: canManage || you ? u.email || "" : "",
        phone: canManage || you ? u.phone || "" : "",
        role: m.role,
        branchIds: (m.branchIds || []).map(String),
        since: m.createdAt,
        you,
        canEdit: !you && can.includes(m.role) && withinScope(membership, m.branchIds),
      };
    })
    .sort((a, b) => roleOrder[a.role] - roleOrder[b.role] || new Date(a.since) - new Date(b.since));
  let invitations = [];
  if (canManage) {
    const inv = await Invitation.find({ organizationId: org._id, status: "pending" }).sort({ createdAt: -1 }).lean();
    invitations = inv.filter((i) => !expired(i, now)).map((i) => ({ ...invitationView(i, org, { now }), canCancel: can.includes(i.role) && withinScope(membership, i.branchIds) }));
  }
  return { members: rows, invitations, canManage, assignableRoles: can, organizationType: org.type, roles: ["owner", "manager", ...(members.STAFF_ROLES[org.type] || members.STAFF_ROLES.bloodbank)], yourBranchIds: (membership.branchIds || []).map(String) };
}

// ---- invitations -------------------------------------------------------------------------

async function invite(user, orgId, body = {}, { now = Date.now() } = {}) {
  const { membership, org } = await members.requireOrgPermission(user._id, orgId, "staff.manage");
  if (org.status !== "verified") throw new ApplicationError(423, "ORGANIZATION_SUSPENDED", "You can add staff again once the organization is active.");
  const role = String(body.role || "");
  if (!manageableRoles(membership.role, org.type).includes(role)) {
    throw new ApplicationError(403, "NOT_ALLOWED", role === "owner" ? "Ownership moves only through an ownership transfer." : "Your role can't give this role.", { role: "Choose another role." });
  }
  const branchIds = await cleanBranches(org, membership, body.branchIds);
  const target = await require("./requests").findTargetUser(body.contact, { excludeUserId: user._id });
  const existing = await Membership.findOne({ organizationId: org._id, userId: target._id, status: "active" }).lean();
  if (existing) throw new ApplicationError(409, "ALREADY_MEMBER", "This person is already on your team.", { contact: "Already on your team." });
  const [count, pending] = await Promise.all([
    Membership.countDocuments({ organizationId: org._id, status: "active" }),
    Invitation.countDocuments({ organizationId: org._id, status: "pending", expiresAt: { $gt: new Date(now) } }),
  ]);
  if (count >= MAX_MEMBERS) throw new ApplicationError(409, "TEAM_FULL", `A team can have up to ${MAX_MEMBERS} members.`);
  if (pending >= MAX_PENDING) throw new ApplicationError(409, "TOO_MANY_INVITATIONS", "Too many invitations are waiting. Cancel some first.");
  // An expired invitation to the same person makes way for the new one.
  await Invitation.updateMany({ organizationId: org._id, targetUserId: target._id, status: "pending", expiresAt: { $lte: new Date(now) } }, { $set: { status: "expired" } });
  let inv;
  try {
    inv = await Invitation.create({
      organizationId: org._id,
      targetUserId: target._id,
      targetName: target.name || "",
      role,
      branchIds,
      invitedBy: user._id,
      invitedByName: nameOf(user),
      expiresAt: new Date(now + INVITE_DAYS * 24 * 3600 * 1000),
    });
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "ALREADY_INVITED", "This person already has an invitation waiting.", { contact: "Already invited." });
    throw err;
  }
  await activity.record({ organizationId: org._id, type: "member_invited", actor: user, data: { role, targetName: target.name || "" } });
  await tell(target._id, "You're invited to join a team", `${nameOf(user)} invited you to join ${orgName(org)}. Open the app to accept or decline.`, "/organization", org._id);
  return invitationView(inv.toObject(), org, { now });
}

async function cancelInvitation(user, orgId, invitationId, { now = Date.now() } = {}) {
  const { membership, org } = await members.requireOrgPermission(user._id, orgId, "staff.manage");
  if (!isId(invitationId)) throw new ApplicationError(404, "NOT_FOUND", "Invitation not found.");
  const inv = await Invitation.findOne({ _id: invitationId, organizationId: org._id }).lean();
  if (!inv) throw new ApplicationError(404, "NOT_FOUND", "Invitation not found.");
  if (!manageableRoles(membership.role, org.type).includes(inv.role) || !withinScope(membership, inv.branchIds)) {
    throw new ApplicationError(403, "NOT_ALLOWED", "Your role can't cancel this invitation.");
  }
  const done = await Invitation.findOneAndUpdate({ _id: inv._id, status: "pending" }, { $set: { status: "cancelled", answeredAt: new Date(now) } }, { new: true }).lean();
  if (!done) throw new ApplicationError(409, "NOT_OPEN", "This invitation was already answered.");
  return invitationView(done, org, { now });
}

/** Invitations waiting for this person. */
async function mine(user, { now = Date.now() } = {}) {
  const inv = await Invitation.find({ targetUserId: user._id, status: "pending", expiresAt: { $gt: new Date(now) } }).sort({ createdAt: -1 }).lean();
  const Organization = require("../../models/organizationModel");
  const orgs = await Organization.find({ _id: { $in: inv.map((i) => i.organizationId) } }).lean();
  const branches = await Branch.find({ _id: { $in: inv.flatMap((i) => i.branchIds || []) } }).select("name").lean();
  return inv.map((i) => ({
    ...invitationView(i, orgs.find((o) => same(o._id, i.organizationId)), { now }),
    branchNames: (i.branchIds || []).map((b) => (branches.find((x) => same(x._id, b)) || {}).name).filter(Boolean),
  }));
}

async function loadMine(user, invitationId, now) {
  if (!isId(invitationId)) throw new ApplicationError(404, "NOT_FOUND", "Invitation not found.");
  const inv = await Invitation.findOne({ _id: invitationId, targetUserId: user._id }).lean();
  if (!inv) throw new ApplicationError(404, "NOT_FOUND", "Invitation not found.");
  if (inv.status !== "pending") throw new ApplicationError(409, "NOT_OPEN", "This invitation is no longer open.");
  if (expired(inv, now)) throw new ApplicationError(410, "EXPIRED", "This invitation has expired. Ask for a new one.");
  return inv;
}

async function accept(user, invitationId, { now = Date.now() } = {}) {
  const inv = await loadMine(user, invitationId, now);
  const Organization = require("../../models/organizationModel");
  const org = await Organization.findById(inv.organizationId).lean();
  if (!org || !["verified", "suspended"].includes(org.status)) throw new ApplicationError(409, "ORGANIZATION_NOT_ACTIVE", "This organization can't take new members now.");
  if (user.isBanned || user.isVerified === false) throw new ApplicationError(403, "USER_NOT_ELIGIBLE", "Your account must be verified and in good standing.");
  const claimed = await Invitation.findOneAndUpdate({ _id: inv._id, status: "pending" }, { $set: { status: "accepted", answeredAt: new Date(now) } }, { new: true }).lean();
  if (!claimed) throw new ApplicationError(409, "NOT_OPEN", "This invitation is no longer open.");
  // The membership document is reused if they were on the team before.
  const existing = await Membership.findOne({ organizationId: org._id, userId: user._id }).lean();
  if (existing && existing.status === "active") {
    return { organizationId: String(org._id), role: existing.role };
  }
  await Membership.findOneAndUpdate(
    { organizationId: org._id, userId: user._id },
    { $set: { role: inv.role, branchIds: inv.branchIds || [], status: "active", revokedAt: null, revokedReason: "" } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  await activity.record({ organizationId: org._id, type: "member_joined", actor: user, data: { role: inv.role } });
  await tell(inv.invitedBy, "Invitation accepted", `${nameOf(user)} joined ${orgName(org)}.`, `/organization/team/${org._id}`, org._id);
  return { organizationId: String(org._id), role: inv.role };
}

async function decline(user, invitationId, { now = Date.now() } = {}) {
  const inv = await loadMine(user, invitationId, now);
  const done = await Invitation.findOneAndUpdate({ _id: inv._id, status: "pending" }, { $set: { status: "declined", answeredAt: new Date(now) } }, { new: true }).lean();
  if (!done) throw new ApplicationError(409, "NOT_OPEN", "This invitation is no longer open.");
  await activity.record({ organizationId: inv.organizationId, type: "invitation_declined", actor: user, data: { role: inv.role } });
  await tell(inv.invitedBy, "Invitation declined", `${nameOf(user)} declined the invitation.`, `/organization/team/${inv.organizationId}`, inv.organizationId);
  return { ok: true };
}

// ---- changing and removing members -------------------------------------------------------

async function loadTarget(user, orgId, membershipId) {
  const { membership, org } = await members.requireOrgPermission(user._id, orgId, "staff.manage");
  if (!isId(membershipId)) throw new ApplicationError(404, "NOT_FOUND", "Team member not found.");
  const target = await Membership.findOne({ _id: membershipId, organizationId: org._id, status: "active" }).lean();
  if (!target) throw new ApplicationError(404, "NOT_FOUND", "Team member not found.");
  if (same(target.userId, user._id)) throw new ApplicationError(403, "NOT_ALLOWED", "You can't change your own role. Ask the owner.");
  if (!manageableRoles(membership.role, org.type).includes(target.role) || !withinScope(membership, target.branchIds)) {
    throw new ApplicationError(403, "NOT_ALLOWED", target.role === "owner" ? "The owner can only change through an ownership transfer." : "Your role can't change this team member.");
  }
  return { membership, org, target };
}

/** A driver who is on a trip keeps their role until it ends (the patient comes first). */
function refuseIfOnTrip(m) {
  if (m.driver && m.driver.currentTripId) throw new ApplicationError(409, "ON_TRIP", "This driver is on a trip. Try again once it ends.");
}

async function update(user, orgId, membershipId, body = {}) {
  const { membership, org, target } = await loadTarget(user, orgId, membershipId);
  const role = body.role === undefined ? target.role : String(body.role);
  if (role !== target.role) refuseIfOnTrip(target);
  if (!manageableRoles(membership.role, org.type).includes(role)) throw new ApplicationError(403, "NOT_ALLOWED", "Your role can't give this role.", { role: "Choose another role." });
  const branchIds = body.branchIds === undefined ? target.branchIds || [] : await cleanBranches(org, membership, body.branchIds);
  // Optimistic: only if nobody changed the member in between.
  const done = await Membership.findOneAndUpdate(
    { _id: target._id, status: "active", role: target.role, updatedAt: target.updatedAt },
    { $set: { role, branchIds } },
    { new: true },
  ).lean();
  if (!done) throw new ApplicationError(409, "STALE", "This team member changed since you opened the list. Reload it.");
  const changedRole = role !== target.role;
  await activity.record({ organizationId: org._id, type: "member_changed", actor: user, data: { role, previousRole: target.role } });
  const u = await User.findById(target.userId).select("name").lean();
  await tell(target.userId, "Your role changed", changedRole ? `You are now ${roleLabel(role)} at ${orgName(org)}.` : `Your branches at ${orgName(org)} changed.`, `/organization/org/${org._id}`, org._id);
  return { id: String(done._id), name: (u && u.name) || "", role: done.role, branchIds: (done.branchIds || []).map(String) };
}

async function remove(user, orgId, membershipId, { now = Date.now() } = {}) {
  const { org, target } = await loadTarget(user, orgId, membershipId);
  refuseIfOnTrip(target);
  const done = await Membership.findOneAndUpdate(
    { _id: target._id, status: "active", "driver.currentTripId": null },
    { $set: { status: "revoked", revokedAt: new Date(now), revokedReason: "removed" } },
    { new: true },
  ).lean();
  if (!done) throw new ApplicationError(409, "STALE", "This team member changed since you opened the list. Reload it.");
  await activity.record({ organizationId: org._id, type: "member_removed", actor: user, data: { role: target.role } });
  await tell(target.userId, "Removed from a team", `You are no longer part of ${orgName(org)}.`, "/organization", org._id);
  return { ok: true };
}

/** A member leaves on their own. The owner can't: they transfer ownership first. */
async function leave(user, orgId, { now = Date.now() } = {}) {
  const { membership, org } = await members.requireOrgPermission(user._id, orgId, "org.view");
  if (membership.role === "owner") throw new ApplicationError(403, "OWNER_CANNOT_LEAVE", "Transfer ownership before you leave.");
  refuseIfOnTrip(membership);
  await Membership.updateOne({ _id: membership._id, status: "active", "driver.currentTripId": null }, { $set: { status: "revoked", revokedAt: new Date(now), revokedReason: "left" } });
  await activity.record({ organizationId: org._id, type: "member_left_self", actor: user, data: { role: membership.role } });
  await members.notifyMembers(org._id, {
    title: "A team member left",
    message: `${nameOf(user)} left ${orgName(org)}.`,
    link: `/organization/team/${org._id}`,
    roles: ["owner", "manager"],
  });
  return { ok: true };
}

function roleLabel(role) {
  return { manager: "a manager", inventory_officer: "an inventory officer", front_desk: "front desk staff", dispatcher: "a dispatcher", driver: "a driver", coordinator: "a care coordinator", reception: "reception staff" }[role] || role;
}

module.exports = {
  INVITE_DAYS,
  MAX_MEMBERS,
  MAX_PENDING,
  manageableRoles,
  withinScope,
  list,
  invite,
  cancelInvitation,
  mine,
  accept,
  decline,
  update,
  remove,
  leave,
  setNotifier,
};
