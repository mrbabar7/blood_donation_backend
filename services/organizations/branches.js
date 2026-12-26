// Branches of a verified organization (F5). Details people rely on but nobody verified
// (phone, opening hours and days, the branch's display name) can be changed by the owner
// or a manager of that branch at once. What the review checked (address, map pin,
// licence) can't be changed here: a new location needs its own licence, so it is added
// as a new branch and the old one closed. Licences are renewed with a licence renewal.
const mongoose = require("mongoose");
const Branch = require("../../models/organizationBranchModel");
const BloodBank = require("../../models/bankModel");
const Reservation = require("../../models/reservationModel");
const Request = require("../../models/organizationRequestModel");
const members = require("./members");
const activity = require("./activity");
const listing = require("./listing");
const v = require("./validation");
const pause = require("./branchPause");
const { ApplicationError } = require("./applications");

const isId = (x) => mongoose.isValidObjectId(x);
const nameOf = (u) => String((u && u.name) || "Someone");
const EDITABLE = ["name", "phone", "open24h", "openMinutes", "closeMinutes", "operatingDays"];

let notifyUser = (payload) => require("../../controllers/notificationController").createNotification(payload);
function setNotifier(fn) { notifyUser = fn; }

function view(b, l, now) {
  return {
    id: String(b._id),
    name: b.name,
    isMain: !!b.isMain,
    status: b.status,
    phone: b.phone,
    address: { province: b.address.province, city: b.address.city, fullAddress: b.address.fullAddress },
    location: b.location,
    open24h: !!b.open24h,
    openMinutes: b.openMinutes,
    closeMinutes: b.closeMinutes,
    operatingDays: b.operatingDays || [],
    licence: { number: b.licence.number, authorityName: b.licence.authorityName, issueDate: b.licence.issueDate, expiryDate: b.licence.expiryDate },
    listed: !!(l && listing.isPublicListing(l)),
    hiddenReason: l && !listing.isPublicListing(l) ? l.suspendReason || "" : "",
    closedAt: b.closedAt || null,
    closedReason: b.closedReason || "",
    updatedAt: b.updatedAt,
  };
}

async function list(user, orgId, { now = Date.now() } = {}) {
  const { membership, org } = await members.requireOrgPermission(user._id, orgId, "org.view");
  const all = await Branch.find({ organizationId: org._id, status: { $in: ["active", "closed"] } }).sort({ isMain: -1, status: 1, createdAt: 1 }).lean();
  const mine = all.filter((b) => members.coversBranch(membership, b._id));
  const listings = await listing.listingModelFor(org.type).find({ branchId: { $in: mine.map((b) => b._id) } }).select("branchId isVerified isSuspended organizationId suspendReason").lean();
  const pending = await Request.find({ organizationId: org._id, type: "new_branch", open: true }).select("status data.branch.name data.branch.city").lean();
  const can = (branchId) => members.can(membership, "branch.manage", { branchId });
  const mayPause = pause.available(org) && members.can(membership, "branch.pause");
  return {
    branches: mine.map((b) => ({
      ...view(b, listings.find((l) => String(l.branchId) === String(b._id)), now),
      ...pause.view(b),
      canPause: mayPause && b.status === "active" && !pause.view(b).pausedByOwner,
      canResume: mayPause && b.status === "active" && !!pause.view(b).pausedByOwner,
      canEdit: can(b._id) && b.status === "active",
      canClose: can(b._id) && b.status === "active" && !b.isMain && !(membership.branchIds || []).length,
    })),
    pendingBranches: pending.map((r) => ({ requestId: String(r._id), status: r.status, name: (r.data && r.data.branch && r.data.branch.name) || "", city: (r.data && r.data.branch && r.data.branch.city) || "" })),
    canAdd: can() && !(membership.branchIds || []).length && org.status === "verified",
  };
}

async function loadBranch(user, orgId, branchId, permission = "branch.manage") {
  if (!isId(branchId)) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  const ctx = await members.requireOrgPermission(user._id, orgId, permission, { branchId });
  const branch = await Branch.findOne({ _id: branchId, organizationId: ctx.org._id }).lean();
  if (!branch) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  return { ...ctx, branch };
}

async function update(user, orgId, branchId, body = {}, { now = Date.now() } = {}) {
  const { org, branch } = await loadBranch(user, orgId, branchId);
  if (branch.status !== "active") throw new ApplicationError(409, "NOT_ACTIVE", "Only an active branch can be changed.");
  const locked = Object.keys(body).filter((k) => !EDITABLE.includes(k) && k !== "updatedAt");
  if (locked.length) {
    throw new ApplicationError(400, "VERIFIED_FIELD", "The address, map pin and licence were verified by our team. A new location is added as a new branch; a licence is renewed with a licence renewal.", Object.fromEntries(locked.map((k) => [k, "Can't be changed here."])));
  }
  const input = {};
  for (const k of EDITABLE) if (k in body) input[k] = body[k];
  const res = v.validateBranch(input);
  const errors = { ...res.errors };
  if ("name" in input && !res.value.name) errors.name = errors.name || "Give the branch a name.";
  if ("phone" in input && !res.value.phone) errors.phone = errors.phone || "Give a phone number.";
  const next = { ...branch, ...res.value };
  if (!next.open24h && (next.openMinutes == null || next.closeMinutes == null)) errors.openMinutes = errors.openMinutes || "Give the opening hours, or mark it open 24 hours.";
  if ("operatingDays" in input && !(res.value.operatingDays || []).length) errors.operatingDays = "Choose the days it is open.";
  if (Object.keys(errors).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", errors);
  const set = { ...res.value };
  if (set.open24h === true) { set.openMinutes = null; set.closeMinutes = null; }
  // Only if nobody changed the branch since it was read.
  const filter = { _id: branch._id, status: "active" };
  if (body.updatedAt) filter.updatedAt = new Date(body.updatedAt);
  const saved = await Branch.findOneAndUpdate(filter, { $set: set }, { new: true }).lean();
  if (!saved) throw new ApplicationError(409, "STALE", "This branch changed since you opened it. Reload it.");
  await listing.syncOrganization(org._id, { now });
  await activity.record({ organizationId: org._id, branchId: branch._id, type: "branch_updated", actor: user, data: { fields: Object.keys(set) } });
  const l = await listing.listingModelFor(org.type).findOne({ branchId: branch._id }).select("isVerified isSuspended organizationId suspendReason").lean();
  return view(saved, l, now);
}

/** The owner pauses a branch, or lifts their own pause. See branchPause.js. */
async function setPause(user, orgId, branchId, paused, body = {}, { now = Date.now() } = {}) {
  const { org, branch } = await loadBranch(user, orgId, branchId, "branch.pause");
  if (!pause.available(org)) throw new ApplicationError(404, "NOT_FOUND", "This isn't part of this organization.");
  const done = paused
    ? await pause.pause(org, branch, "owner", { by: user._id, reason: pause.reasonOf(body, 5) }, { actor: user, now })
    : await pause.resume(org, branch, "owner", { actor: user, now });
  return { branch: { id: String(branch._id), name: branch.name, ...pause.view(done.branch) }, ...(paused ? { requestsClosed: done.requestsClosed } : {}) };
}

/**
 * Closes a branch: its listing is hidden and pending reservations there are closed with
 * a message. The main branch can't be closed (it holds the organization's licence).
 */
async function close(user, orgId, branchId, body = {}, { now = Date.now() } = {}) {
  const { org, branch, membership } = await loadBranch(user, orgId, branchId);
  if ((membership.branchIds || []).length) throw new ApplicationError(403, "NOT_ALLOWED", "Only the owner or a manager of every branch can close a branch.");
  if (branch.isMain) throw new ApplicationError(409, "MAIN_BRANCH", "The main branch can't be closed.");
  const reason = String(body.reason || "").trim().slice(0, 500);
  if (reason.length < 5) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { reason: "Say why it is closing (at least 5 characters)." });
  const newBloodBank = org.type === "bloodbank" && require("../bloodBank/switch").isOn();
  if (newBloodBank) await require("../bloodBank/requests").requireBranchEmpty(branch._id, { now });
  const done = await Branch.findOneAndUpdate(
    { _id: branch._id, status: "active" },
    // dedupeActive stays on: a closed branch's licence still can't be reused by someone else.
    { $set: { status: "closed", closedAt: new Date(now), closedBy: user._id, closedReason: reason } },
    { new: true },
  ).lean();
  if (!done) throw new ApplicationError(409, "NOT_ACTIVE", "This branch is already closed.");
  await listing.syncOrganization(org._id, { now });
  const l = org.type === "bloodbank" ? await BloodBank.findOne({ branchId: branch._id }).select("_id name").lean() : null;
  let closed = 0;
  // Ambulance stations: open requests and trips there end, and the requester is told. The new
  // Blood Bank closes its waiting requests the same way.
  if (org.type !== "bloodbank" || newBloodBank) closed = await require("./typeHooks").closeForBranch(org, branch._id, "branch_closed", { now });
  if (l) {
    // Waiting and held reservations both end: nobody will be there to hand the blood over.
    const pending = await Reservation.find({ bankId: l._id, status: { $in: ["pending", "confirmed"] } }).lean();
    for (const r of pending) {
      const ok = await Reservation.findOneAndUpdate(
        { _id: r._id, status: r.status },
        {
          $set: { status: "cancelled", closedReason: "branch_closed", respondedAt: new Date(now) },
          $push: { history: { status: "cancelled", at: new Date(now), by: "system", note: "branch_closed" } },
          $inc: { revision: 1 },
        },
      );
      if (!ok) continue;
      closed += 1;
      try {
        await notifyUser({
          userId: r.userId,
          title: "Reservation closed",
          message: `${r.bankName} has closed and can't hold blood for you. Please choose another blood bank in Find Services.`,
          link: "/directories",
          category: "status",
        });
      } catch (_) { /* best effort */ }
    }
  }
  await activity.record({ organizationId: org._id, branchId: branch._id, type: "branch_closed", actor: user, data: { name: branch.name, reservationsClosed: closed } });
  await members.notifyMembers(org._id, {
    title: "A branch was closed",
    message: `${branch.name} was closed by ${nameOf(user)}.`,
    link: `/organization/branches/${org._id}`,
    roles: ["owner", "manager"],
    exceptUserId: user._id,
  });
  return { branch: view(done, null, now), reservationsClosed: closed };
}

module.exports = { EDITABLE, list, update, setPause, close, setNotifier };
