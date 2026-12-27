// Who may do what inside an organization (F2/F4). Every organization route asks this
// module, so the rules live in one place and are enforced on the server.
//
// Roles (one per membership):
//   owner              one per organization; full control, including ownership transfer
//   manager            runs the organization day to day, manages staff below manager
//   inventory_officer  keeps blood stock up to date
//   front_desk         answers blood requests and hands blood over
//   dispatcher         (ambulance) answers emergency requests and sends vehicles
//   driver             (ambulance) drives the trips given to them
//   coordinator        (hospital) keeps departments, services and availability up to date
//                      and answers patient requests
//   reception          (hospital) answers patient requests and updates bed availability
// A membership may be limited to some branches (branchIds); empty means every branch. It may
// also give a different role at each branch (branchRoles). Ask `can` or `roleAt`, not
// `membership.role`, when the branch matters.
const mongoose = require("mongoose");
const Organization = require("../../models/organizationModel");
const Membership = require("../../models/organizationMembershipModel");
const { ApplicationError } = require("./applications");
const oldRecords = require("../bloodBank/oldRecords");

const ROLE_PERMISSIONS = Object.freeze({
  owner: ["*"],
  manager: [
    "org.view",
    "org.edit",
    "licence.renew",
    "staff.manage",
    "branch.manage",
    "inventory.view",
    "inventory.update",
    "reservations.view",
    "reservations.manage",
    "reservations.finish",
    "requests.view",
    "requests.manage",
    "reports.view",
    "fleet.view",
    "fleet.manage",
    "dispatch.view",
    "dispatch.manage",
    "departments.view",
    "departments.manage",
    "availability.update",
    "intake.view",
    "intake.manage",
  ],
  inventory_officer: ["org.view", "inventory.view", "inventory.update", "reservations.view"],
  front_desk: ["org.view", "inventory.view", "reservations.view", "reservations.manage", "reservations.finish", "requests.view", "requests.manage"],
  // Ambulance services.
  dispatcher: ["org.view", "fleet.view", "dispatch.view", "dispatch.manage"],
  driver: ["org.view", "fleet.view", "trips.drive"],
  // Hospitals.
  coordinator: ["org.view", "departments.view", "departments.manage", "availability.update", "intake.view", "intake.manage"],
  reception: ["org.view", "departments.view", "availability.update", "intake.view", "intake.manage"],
});

// Staff roles (below owner and manager) for each organization type.
const STAFF_ROLES = Object.freeze({
  bloodbank: Object.freeze(["inventory_officer", "front_desk"]),
  ambulance: Object.freeze(["dispatcher", "driver"]),
  hospital: Object.freeze(["coordinator", "reception"]),
});

// Only the owner may do these, whatever else a role allows.
const OWNER_ONLY = new Set(["ownership.transfer", "staff.manage_managers", "org.close", "branch.pause"]);

// What a member may still do while the organization is suspended: look, and fix the
// reason (renew a licence, hand over ownership). Nothing that serves the public.
const ALLOWED_WHILE_SUSPENDED = new Set(["org.view", "licence.renew", "ownership.transfer", "inventory.view", "reservations.view", "requests.view", "reports.view", "staff.manage", "fleet.view", "dispatch.view", "trips.drive", "departments.view", "intake.view", "reservations.finish"]);
// reservations.finish: blood that was already held can still be handed over or let go.
// trips.drive: a driver can still finish a trip that was under way when the suspension
// began (a patient may be in the ambulance). No new trip can be given while suspended.

// Permissions that only mean something for one organization type. A blood bank manager
// has no fleet, and an ambulance manager has no blood inventory.
const PERMISSION_TYPES = Object.freeze({
  inventory: "bloodbank",
  reservations: "bloodbank",
  fleet: "ambulance",
  dispatch: "ambulance",
  trips: "ambulance",
  departments: "hospital",
  availability: "hospital",
  intake: "hospital",
});
const fitsType = (permission, type) => {
  const t = PERMISSION_TYPES[String(permission).split(".")[0]];
  return !type || !t || t === type;
};

/** True if the role allows the permission (in an organization of `type`, when given). */
function roleCan(role, permission, type = null) {
  if (!fitsType(permission, type)) return false;
  if (OWNER_ONLY.has(permission)) return role === "owner";
  const perms = ROLE_PERMISSIONS[role] || [];
  return perms.includes("*") || perms.includes(permission);
}

function permissionsOf(role, type = null) {
  const all = new Set();
  for (const list of Object.values(ROLE_PERMISSIONS)) list.forEach((p) => p !== "*" && all.add(p));
  OWNER_ONLY.forEach((p) => all.add(p));
  return [...all].filter((p) => roleCan(role, p, type)).sort();
}

const isId = (x) => mongoose.isValidObjectId(x);

/** True if the membership covers the branch (or every branch). */
function coversBranch(membership, branchId) {
  if (!branchId || !membership.branchIds || membership.branchIds.length === 0) return true;
  return membership.branchIds.some((b) => String(b) === String(branchId));
}

const hasBranchRoles = (m) => !!(m.branchRoles && m.branchRoles.length);

/** The person's role at a branch, or null when they don't work there. */
function roleAt(membership, branchId) {
  if (!coversBranch(membership, branchId)) return null;
  if (!branchId || !hasBranchRoles(membership)) return membership.role;
  const row = membership.branchRoles.find((r) => String(r.branchId) === String(branchId));
  return row ? row.role : null;
}

/** Every role the person has in the organization. */
const rolesOf = (membership) => (hasBranchRoles(membership) ? [...new Set(membership.branchRoles.map((r) => r.role))] : [membership.role]);

// Least access first. Only used to pick one role where a single one has to be named.
const ROLE_ORDER = ["front_desk", "inventory_officer", "manager", "owner"];
const leastRole = (roles) => [...roles].sort((a, b) => ROLE_ORDER.indexOf(a) - ROLE_ORDER.indexOf(b))[0];

/**
 * The membership limited to the branches where it allows `permission`, or null when it
 * allows it nowhere. Its `branchIds` are then right for any list or check that follows.
 */
function limitTo(membership, permission, type = null) {
  if (!hasBranchRoles(membership)) return roleCan(membership.role, permission, type) ? membership : null;
  const rows = membership.branchRoles.filter((r) => roleCan(r.role, permission, type));
  if (!rows.length) return null;
  return { ...membership, role: leastRole(rows.map((r) => r.role)), branchIds: rows.map((r) => r.branchId), branchRoles: rows };
}

/** True if the membership allows `permission` at the branch, or at any branch when none is given. */
function can(membership, permission, { branchId = null, type = null } = {}) {
  const m = limitTo(membership, permission, type);
  return !!m && coversBranch(m, branchId);
}

/**
 * The caller's active membership in the organization, checked for `permission`.
 * Throws 404 when they are not a member (so organizations can't be probed), 403 when the
 * role doesn't allow it, and 423 when the organization's status doesn't allow it. The
 * membership returned is limited to the branches where the permission is allowed, and its
 * role is the one at `branchId` when a branch is given.
 */
async function requireOrgPermission(userId, organizationId, permission, { branchId = null } = {}) {
  if (!isId(organizationId)) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  const found = await Membership.findOne({ userId, organizationId, status: "active" }).lean();
  if (!found) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  const org = await Organization.findById(organizationId).lean();
  if (!org || (await oldRecords.isOld(org._id))) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  if (!fitsType(permission, org.type)) throw new ApplicationError(404, "NOT_FOUND", "This isn't part of this organization.");
  const allowed = limitTo(found, permission);
  if (!allowed) throw new ApplicationError(403, "NOT_ALLOWED", "Your role doesn't allow this. Ask the owner or a manager.");
  if (!coversBranch(found, branchId)) throw new ApplicationError(403, "NOT_YOUR_BRANCH", "You don't work at this branch.");
  if (!coversBranch(allowed, branchId)) throw new ApplicationError(403, "NOT_ALLOWED", "Your role at this branch doesn't allow this. Ask the owner or a manager.");
  const membership = branchId ? { ...allowed, role: roleAt(allowed, branchId) } : allowed;
  if (org.status === "suspended" && !ALLOWED_WHILE_SUSPENDED.has(permission)) {
    throw new ApplicationError(423, "ORGANIZATION_SUSPENDED", "This organization is suspended. Only viewing, licence renewal and ownership changes are possible.");
  }
  if (!["verified", "suspended"].includes(org.status)) {
    throw new ApplicationError(423, "ORGANIZATION_NOT_ACTIVE", "This organization isn't verified.");
  }
  return { membership, org };
}

/** Active memberships of the user, with their organizations (newest first). */
async function membershipsOf(userId) {
  const ms = await oldRecords.withoutOld(await Membership.find({ userId, status: "active" }).sort({ createdAt: -1 }).lean(), (m) => m.organizationId);
  if (!ms.length) return [];
  const orgs = await Organization.find({ _id: { $in: ms.map((m) => m.organizationId) } }).lean();
  return ms
    .map((m) => ({ membership: m, org: orgs.find((o) => String(o._id) === String(m.organizationId)) }))
    .filter((x) => x.org && ["verified", "suspended"].includes(x.org.status));
}

async function notifyMembers(organizationId, { title, message, link, roles = null, branchId = null, exceptUserId = null }) {
  const notify = require("../../controllers/notificationController").createNotification;
  const filter = { organizationId, status: "active" };
  if (roles) filter.$or = [{ role: { $in: roles } }, { "branchRoles.role": { $in: roles } }];
  const ms = await Membership.find(filter).select("userId role branchIds branchRoles").lean();
  for (const m of ms) {
    // About one branch: only people with that role there.
    if (branchId && roles && !roles.includes(roleAt(m, branchId))) continue;
    if (exceptUserId && String(m.userId) === String(exceptUserId)) continue;
    try {
      await notify({ userId: m.userId, title, message, link, data: { organizationId: String(organizationId) }, critical: true });
    } catch (_) { /* best effort */ }
  }
}

/**
 * The person stopped being a valid owner or member (account deleted or banned). Their
 * memberships end. An organization that loses its owner is suspended until an ownership
 * transfer confirms a new owner, so nobody acts for it without an accountable owner.
 */
async function handleMemberLost(userId, reason, { now = Date.now() } = {}) {
  const Application = require("../../models/organizationApplicationModel");
  const Request = require("../../models/organizationRequestModel");
  const listing = require("./listing");
  const ms = await Membership.find({ userId, status: "active" }).lean();
  let suspended = 0;
  for (const m of ms) {
    await Membership.updateOne({ _id: m._id }, { $set: { status: "revoked", revokedAt: new Date(now), revokedReason: reason } });
    if (m.role !== "owner") {
      await require("./activity").record({ organizationId: m.organizationId, type: "member_left", data: { role: m.role, reason } });
      continue;
    }
    // An old blood bank isn't part of the service: there is nothing to suspend or restore.
    if (await oldRecords.isOld(m.organizationId)) continue;
    const reasonText =
      reason === "banned"
        ? "The owner's account was suspended by the platform. A new owner must be confirmed."
        : "The owner's account was closed. A new owner must be confirmed.";
    const org = await Organization.findOneAndUpdate(
      { _id: m.organizationId, status: "verified" },
      { $set: { status: "suspended", suspension: { reason: reasonText, code: "owner_left", at: new Date(now), by: null } } },
      { new: true },
    ).lean();
    const current = org || (await Organization.findById(m.organizationId).lean());
    if (org) suspended += 1;
    if (org) await require("./typeHooks").closeWaiting(org, "service_suspended", { now }).catch(() => {});
    const app = current && current.applicationId ? await Application.findById(current.applicationId).lean() : null;
    if (app) await listing.syncListing(app, { now }).catch(() => {});
    await require("./activity").record({ organizationId: m.organizationId, type: "organization_owner_left", data: { reason } });
    try {
      await require("../adminNotificationService").notifyAdmins({
        title: `${current && current.type === "ambulance" ? "An ambulance service" : current && current.type === "hospital" ? "A hospital" : "A blood bank"} lost its owner`,
        message: `${current ? current.tradingName || current.legalName : "An organization"} was suspended because its owner's account was ${reason === "banned" ? "banned" : "closed"}. Start an ownership transfer to restore it.`,
        link: app ? `/organization-applications/${app._id}` : "/organization-requests",
        category: "verification",
      });
    } catch (_) { /* best effort */ }
    await notifyMembers(m.organizationId, {
      title: "Your organization is suspended",
      message: "The owner's account is no longer active. The platform team will contact you to confirm a new owner.",
      link: "/organization",
    });
  }
  await require("../../models/organizationInvitationModel").updateMany({ targetUserId: userId, status: "pending" }, { $set: { status: "cancelled", answeredAt: new Date(now) } });
  // Ownership transfers waiting for this person can't complete any more.
  await Request.updateMany(
    { targetUserId: userId, status: { $in: ["awaiting_acceptance", "submitted"] }, open: true },
    { $set: { status: "cancelled", open: false }, $push: { history: { type: "cancelled", actorType: "system", data: { reason } } } },
  );
  return { revoked: ms.length, suspended };
}

module.exports = {
  STAFF_ROLES,
  ROLE_PERMISSIONS,
  OWNER_ONLY,
  ALLOWED_WHILE_SUSPENDED,
  roleCan,
  permissionsOf,
  coversBranch,
  hasBranchRoles,
  roleAt,
  rolesOf,
  leastRole,
  limitTo,
  can,
  requireOrgPermission,
  membershipsOf,
  notifyMembers,
  handleMemberLost,
};
