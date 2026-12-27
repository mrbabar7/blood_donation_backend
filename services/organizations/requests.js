// Licence renewals and ownership transfers for verified organizations (F2).
//
// Licence renewal: the owner or a manager enters the renewed licence's number and dates
// and uploads a copy; the platform team checks it with the licensing authority and
// approves. The branch licence is replaced, and a blood bank suspended only because its
// licence expired is reinstated at once.
//
// Ownership transfer: the owner names the new owner (a verified account, by email or
// phone), or a platform admin does when the owner is gone. The new owner accepts in the
// app with their CNIC and, when an admin started it, a signed ownership document. Two
// different admins must approve. The new owner then holds the organization; the former
// owner stays on as a manager or leaves, as the owner chose.
const mongoose = require("mongoose");
const Request = require("../../models/organizationRequestModel");
const Organization = require("../../models/organizationModel");
const Branch = require("../../models/organizationBranchModel");
const Membership = require("../../models/organizationMembershipModel");
const Application = require("../../models/organizationApplicationModel");
const User = require("../../models/userMode");
const config = require("./config");
const v = require("./validation");
const storage = require("./documentStorage");
const rc = require("./reviewConfig");
const members = require("./members");
const activity = require("./activity");
const { ApplicationError, checkCity, logEvent } = require("./applications");
const { requireNoConflict } = require("./conflict");
const { BLOOD_FORM } = require("./identityFiles");
const oldRecords = require("../bloodBank/oldRecords");
const bloodBank = require("../bloodBank/registration");

const isId = (x) => mongoose.isValidObjectId(x);
const str = (x, max) => (typeof x === "string" ? x.trim().slice(0, max) : "");
const nameOf = (who) => String((who && who.name) || "Someone");

const FILE_KINDS = {
  licence_renewal: { licence: { label: "Renewed licence", by: "requester", required: true } },
  ownership_transfer: {
    cnic_front: { label: "New owner's CNIC (front)", by: "target", required: true },
    cnic_back: { label: "New owner's CNIC (back)", by: "target", required: true },
    // A signed letter or board resolution handing over the organization. Required when an
    // admin started the transfer (the owner isn't there to consent in the app).
    ownership_document: { label: "Signed ownership document", by: "target", required: "admin_initiated" },
  },
  new_branch: { licence: { label: "Licence for the new branch", by: "requester", required: true } },
};

// Which permission each request type needs from the member who prepares it.
const PREPARE_PERMISSION = { licence_renewal: "licence.renew", ownership_transfer: "ownership.transfer", new_branch: "branch.manage" };

const OPEN_STATUSES = ["draft", "awaiting_acceptance", "submitted"];

let notifyUser = (payload) => require("../../controllers/notificationController").createNotification(payload);
let audit = (entry) => require("../../controllers/admin/auditLogController").writeAuditLog(entry);
function setNotifier(fn) { notifyUser = fn; }
function setAuditWriter(fn) { audit = fn; }

// Ownership transfers always need two different admins; there is no switch to turn this off.
const twoPersonApproval = () => true;

async function tell(userId, title, message, link) {
  if (!userId) return;
  try {
    await notifyUser({ userId, title, message, link, data: { screen: "organization_request" }, critical: true });
  } catch (err) {
    console.error("request notification failed:", err.message);
  }
}

async function auditLog(admin, action) {
  try {
    await audit({ actorId: admin._id, actorName: nameOf(admin), action, category: "verification" });
  } catch (_) { /* best effort */ }
}

async function notifyReviewers(title, message, link) {
  try {
    await require("../adminNotificationService").notifyAdmins({ title, message, link, category: "verification" });
  } catch (_) { /* best effort */ }
}

const ev = (type, actor, data = {}) => ({
  type,
  actorType: actor.type,
  actorId: actor.id || null,
  actorName: actor.name || "",
  at: new Date(),
  data,
});

function orgName(org) {
  return (org && (org.tradingName || org.legalName)) || "your organization";
}

/** Applies an update only if nobody changed the request in between. */
async function commit(reqDoc, filter, update, session = null) {
  const next = await Request.findOneAndUpdate(
    { _id: reqDoc._id, revision: reqDoc.revision, ...filter },
    { ...update, $inc: { revision: 1 } },
    { new: true, lean: true, session },
  );
  if (!next) throw new ApplicationError(409, "STALE", "This request changed since you opened it. Reload it and try again.");
  const pushed = update.$push && update.$push.history;
  // Work in a transaction can run twice, so its caller writes the feed afterwards.
  if (!session && pushed && FEED_EVENTS.has(pushed.type)) await feed(next, pushed);
  return next;
}

// Request events that show in the organization's activity feed (F3). Document uploads
// and views stay in the request's own history.
const FEED_EVENTS = new Set(["started", "submitted", "accepted", "declined", "cancelled", "approved", "rejected"]);

function feed(r, e) {
  return activity.record({
    organizationId: r.organizationId,
    branchId: r.branchId || null,
    type: `${r.type}_${e.type}`,
    actor: e.actorId ? { _id: e.actorId, name: e.actorName } : null,
    actorType: e.actorType === "admin" ? "admin" : "user",
    data: { requestId: String(r._id), ...(r.type === "licence_renewal" && r.data && r.data.number ? { number: r.data.number } : {}), ...(r.targetName ? { targetName: r.targetName } : {}) },
  });
}

/** The Blood Bank: more details, and a short video check of each new branch. */
const isBloodBank = (org) => !!org && org.type === "bloodbank";

async function load(id) {
  if (!isId(id)) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  const r = await Request.findById(id).lean();
  if (!r || (await oldRecords.isOld(r.organizationId))) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  return r;
}

// ---- views -------------------------------------------------------------------------------

function fileView(f) {
  return { id: String(f._id), kind: f.kind, status: f.status, mimeType: f.mimeType, bytes: f.bytes, originalName: f.originalName, uploadedAt: f.createdAt };
}

function missingFiles(r) {
  const kinds = FILE_KINDS[r.type] || {};
  return Object.entries(kinds)
    .filter(([, k]) => k.required === true || (k.required === "admin_initiated" && !!r.requestedByAdmin))
    .filter(([kind]) => !(r.files || []).some((f) => f.kind === kind && f.status === "current"))
    .map(([kind, k]) => ({ kind, label: k.label }));
}

/** What a member or the proposed new owner sees. Reviewer checks and notes stay private. */
function memberView(r, org, { viewerId } = {}) {
  const isTarget = viewerId && r.targetUserId && String(r.targetUserId) === String(viewerId);
  const data = { ...(r.data || {}) };
  delete data.flags; // reviewer-only
  if (data.newOwner && !isTarget) data.newOwner = { fullName: data.newOwner.fullName };
  if (data.newOwner && data.newOwner.cnic) data.newOwner = { ...data.newOwner, cnic: v.formatCnic(data.newOwner.cnic) };
  return {
    id: String(r._id),
    type: r.type,
    status: r.status,
    revision: r.revision,
    organizationId: String(r.organizationId),
    organizationName: orgName(org),
    organizationType: org ? org.type : "",
    branchId: r.branchId ? String(r.branchId) : null,
    requestedByName: r.requestedByName,
    startedByPlatform: !!r.requestedByAdmin,
    targetName: r.targetName,
    youAreNewOwner: !!isTarget,
    youStartedIt: !!(viewerId && r.requestedBy && String(r.requestedBy) === String(viewerId)),
    data,
    files: (r.files || []).filter((f) => f.status === "current").map(fileView),
    missingFiles: missingFiles(r),
    decision: ["approved", "rejected"].includes(r.status) ? { at: r.review.decidedAt, note: r.status === "rejected" ? r.review.note : "" } : null,
    submittedAt: r.submittedAt,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

async function adminView(r) {
  const [org, branch, target, requester] = await Promise.all([
    Organization.findById(r.organizationId).lean(),
    r.branchId ? Branch.findById(r.branchId).lean() : null,
    r.targetUserId ? User.findById(r.targetUserId).select("name email phone isVerified isBanned").lean() : null,
    r.requestedBy ? User.findById(r.requestedBy).select("name email phone").lean() : null,
  ]);
  const owner = await Membership.findOne({ organizationId: r.organizationId, role: "owner", status: "active" }).lean();
  const ownerUser = owner ? await User.findById(owner.userId).select("name email phone").lean() : null;
  const data = { ...(r.data || {}) };
  if (data.newOwner && data.newOwner.cnic) data.newOwner = { ...data.newOwner, cnic: v.formatCnic(data.newOwner.cnic) };
  return {
    id: String(r._id),
    type: r.type,
    status: r.status,
    revision: r.revision,
    organization: org
      ? { id: String(org._id), type: org.type, name: orgName(org), legalName: org.legalName, status: org.status, suspension: org.suspension, applicationId: String(org.applicationId) }
      : null,
    branch: branch ? { id: String(branch._id), name: branch.name, city: branch.address.city, licence: branch.licence } : null,
    requestedBy: requester ? { name: requester.name, email: requester.email, phone: requester.phone } : null,
    requestedByAdminName: r.requestedByAdmin ? r.requestedByName : "",
    currentOwner: ownerUser ? { name: ownerUser.name, email: ownerUser.email, phone: ownerUser.phone } : null,
    target: target ? { id: String(target._id), name: target.name, email: target.email, phone: target.phone, isVerified: target.isVerified, isBanned: !!target.isBanned } : null,
    data,
    files: (r.files || []).map(fileView),
    missingFiles: missingFiles(r),
    review: r.review,
    flags: r.type === "new_branch" ? await flagsView((r.data && r.data.flags) || []) : [],
    twoPersonApproval: r.type === "ownership_transfer" && twoPersonApproval(),
    // Approving a new blood bank branch also needs the short video check (`video`).
    videoRequired: r.type === "new_branch" && r.status === "submitted" && isBloodBank(org),
    identityErasedAt: r.identityErasedAt || null,
    history: (r.history || []).map((h) => ({ type: h.type, actorType: h.actorType, actorName: h.actorName, at: h.at, data: h.data })),
    submittedAt: r.submittedAt,
    createdAt: r.createdAt,
  };
}

// ---- member side ---------------------------------------------------------------------------

async function mainBranchOf(orgId) {
  return Branch.findOne({ organizationId: orgId, isMain: true }).lean();
}

async function listForOrganization(user, orgId) {
  const { org } = await members.requireOrgPermission(user._id, orgId, "org.view");
  const list = await Request.find({ organizationId: org._id }).sort({ createdAt: -1 }).limit(50).lean();
  return list.map((r) => memberView(r, org, { viewerId: user._id }));
}

/** A request the user may see: as a member of the organization, or as the proposed new owner. */
async function loadForUser(user, id, permission = "org.view") {
  const r = await load(id);
  if (r.targetUserId && String(r.targetUserId) === String(user._id)) {
    return { r, org: await Organization.findById(r.organizationId).lean(), asTarget: true };
  }
  const { org, membership } = await members.requireOrgPermission(user._id, r.organizationId, permission);
  return { r, org, membership, asTarget: false };
}

async function getForUser(user, id) {
  const { r, org } = await loadForUser(user, id);
  return memberView(r, org, { viewerId: user._id });
}

async function startLicenceRenewal(user, orgId, body = {}, { now = Date.now() } = {}) {
  const { org, membership } = await members.requireOrgPermission(user._id, orgId, "licence.renew");
  const branch = body.branchId && isId(body.branchId)
    ? await Branch.findOne({ _id: body.branchId, organizationId: org._id }).lean()
    : await mainBranchOf(org._id);
  if (!branch) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  if (!members.coversBranch(membership, branch._id)) throw new ApplicationError(403, "NOT_YOUR_BRANCH", "You don't work at this branch.");
  const data = validateRenewal(body, branch, org, now, { requireAll: false });
  await Request.allowRenewalPerBranch();
  try {
    const r = await Request.create({
      type: "licence_renewal",
      status: "draft",
      organizationId: org._id,
      branchId: branch._id,
      requestedBy: user._id,
      requestedByName: nameOf(user),
      data,
      history: [ev("started", { type: "user", id: user._id, name: nameOf(user) })],
    });
    await feed(r, r.history[0]);
    return memberView(r.toObject(), org, { viewerId: user._id });
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "ALREADY_OPEN", "A licence renewal is already in progress for this branch.");
    throw err;
  }
}

function validateRenewal(body, branch, org, now, { requireAll }) {
  const input = {};
  for (const k of ["number", "issueDate", "expiryDate"]) if (k in body) input[k] = body[k];
  const res = v.validateLicence(input, { province: branch.address.province, type: org.type, now });
  const errors = { ...res.errors };
  if (isBloodBank(org)) {
    // The kind of licence, and the responsible doctor when it is another one than before.
    const kind = bloodBank.validateLicenceKind(body);
    const doctor = bloodBank.validateDoctor(body.doctor);
    Object.assign(errors, kind.errors, doctor.errors);
    Object.assign(res.value, kind.value);
    if (body.doctor) res.value.doctor = doctor.value;
    if (requireAll) for (const m of bloodBank.missingServices({ components: ["whole_blood"] }, body.doctor)) errors[m.field] = `${m.message} is required.`;
  }
  if (requireAll) for (const k of ["number", "issueDate", "expiryDate"]) if (!res.value[k]) errors[k] = errors[k] || "Required.";
  const current = branch.licence && branch.licence.expiryDate;
  if (res.value.expiryDate && current && res.value.expiryDate <= current) {
    errors.expiryDate = "The renewed licence must expire after the current one.";
  }
  if (Object.keys(errors).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", errors);
  return res.value;
}

async function updateLicenceRenewal(user, id, body = {}, { now = Date.now() } = {}) {
  const { r, org } = await loadForUser(user, id, "licence.renew");
  if (r.type !== "licence_renewal" || r.status !== "draft") throw new ApplicationError(409, "NOT_EDITABLE", "This request can't be changed now.");
  if (body.revision !== undefined && Number(body.revision) !== r.revision) throw new ApplicationError(409, "STALE", "This request changed elsewhere. Reload it.");
  const branch = await Branch.findById(r.branchId).lean();
  const data = { ...r.data, ...validateRenewal(body, branch, org, now, { requireAll: false }) };
  const next = await commit(r, { status: "draft" }, { $set: { data } });
  return memberView(next, org, { viewerId: user._id });
}

function canUploadKind(r, kind, asTarget) {
  const def = (FILE_KINDS[r.type] || {})[kind];
  if (!def) return false;
  if (def.by === "target") return asTarget && r.status === "awaiting_acceptance";
  return !asTarget && r.status === "draft";
}

async function uploadFile(user, id, kind, file) {
  const { r, org, asTarget } = await loadForUser(user, id, "org.view");
  if (!asTarget) await members.requireOrgPermission(user._id, r.organizationId, PREPARE_PERMISSION[r.type]);
  if (!canUploadKind(r, kind, asTarget)) throw new ApplicationError(409, "NOT_EDITABLE", "This document can't be uploaded now.");
  const checked = storage.checkDocumentFile(file);
  const saved = await storage.getDocumentStorage().save(file, checked);
  const files = (r.files || []).map((f) => (f.kind === kind && f.status === "current" ? { ...f, status: "replaced" } : f));
  files.push({
    _id: new mongoose.Types.ObjectId(),
    kind,
    status: "current",
    uploadedBy: user._id,
    mimeType: checked.mimeType,
    bytes: file.buffer.length,
    sha256: storage.sha256(file.buffer),
    originalName: String(file.originalname || "").slice(0, 200),
    storage: saved,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  let next;
  try {
    next = await commit(r, { status: r.status }, { $set: { files }, $push: { history: ev("file_uploaded", { type: "user", id: user._id, name: nameOf(user) }, { kind }) } });
  } catch (err) {
    await storage.getDocumentStorage().remove(saved).catch(() => {});
    throw err;
  }
  return memberView(next, org, { viewerId: user._id });
}

async function fileLinkForUser(user, id, fileId) {
  const { r, asTarget } = await loadForUser(user, id, "org.view");
  const f = (r.files || []).find((x) => String(x._id) === String(fileId) && x.status === "current");
  if (!f) throw new ApplicationError(404, "NOT_FOUND", "Document not found.");
  // CNIC images of the new owner are only for them and the platform team.
  if (!asTarget && FILE_KINDS[r.type][f.kind] && FILE_KINDS[r.type][f.kind].by === "target") {
    throw new ApplicationError(404, "NOT_FOUND", "Document not found.");
  }
  const link = await require("./documentAccess").issue(f, { type: "user", id: user._id }, { organizationId: r.organizationId, documentId: f._id, label: f.kind });
  await Request.updateOne({ _id: r._id }, { $push: { history: ev("document_viewed", { type: "user", id: user._id, name: nameOf(user) }, { kind: f.kind }) } });
  return link;
}

async function submitLicenceRenewal(user, id, body = {}, { now = Date.now() } = {}) {
  const { r, org } = await loadForUser(user, id, "licence.renew");
  if (r.type !== "licence_renewal" || r.status !== "draft") throw new ApplicationError(409, "NOT_EDITABLE", "This request can't be sent now.");
  if (body.revision !== undefined && Number(body.revision) !== r.revision) throw new ApplicationError(409, "STALE", "This request changed elsewhere. Reload it.");
  const branch = await Branch.findById(r.branchId).lean();
  validateRenewal(r.data || {}, branch, org, now, { requireAll: true });
  const missing = missingFiles(r);
  if (missing.length) throw new ApplicationError(400, "INCOMPLETE", "Upload the renewed licence first.", { missing });
  const next = await commit(r, { status: "draft" }, {
    $set: { status: "submitted", submittedAt: new Date(now) },
    $push: { history: ev("submitted", { type: "user", id: user._id, name: nameOf(user) }) },
  });
  await notifyReviewers("Licence renewal to check", `${orgName(org)} sent a renewed licence (${next.data.number}).`, `/organization-requests/${r._id}`);
  return memberView(next, org, { viewerId: user._id });
}

/** The requester (or the owner) cancels an open request. */
async function cancel(user, id, { now = Date.now() } = {}) {
  const { r, org, membership, asTarget } = await loadForUser(user, id, "org.view");
  if (asTarget) throw new ApplicationError(403, "NOT_ALLOWED", "Decline the transfer instead.");
  if (!OPEN_STATUSES.includes(r.status)) throw new ApplicationError(409, "NOT_OPEN", "This request is already closed.");
  const mine = r.requestedBy && String(r.requestedBy) === String(user._id);
  if (!mine && membership.role !== "owner") throw new ApplicationError(403, "NOT_ALLOWED", "Only the person who started it or the owner can cancel this request.");
  if (r.requestedByAdmin) throw new ApplicationError(403, "NOT_ALLOWED", "The platform team started this request.");
  const next = await commit(r, { status: r.status }, {
    $set: { status: "cancelled", open: false },
    $push: { history: ev("cancelled", { type: "user", id: user._id, name: nameOf(user) }) },
  });
  if (r.targetUserId) await tell(r.targetUserId, "Ownership transfer cancelled", `The transfer of ${orgName(org)} was cancelled.`, "/organization");
  return memberView(next, org, { viewerId: user._id });
}

// ---- ownership transfer ----------------------------------------------------------------------

async function findTargetUser(contact, { excludeUserId = null } = {}) {
  const c = str(contact, 120);
  if (!c) throw new ApplicationError(400, "INVALID", "Enter the new owner's email or phone number.", { contact: "Required." });
  const or = [];
  if (c.includes("@")) or.push({ email: c.toLowerCase() });
  const digits = c.replace(/\D/g, "");
  if (digits.length >= 10) or.push({ phone: { $regex: `${digits.slice(-10)}$` } });
  if (!or.length) throw new ApplicationError(400, "INVALID", "Enter a valid email or phone number.", { contact: "Enter a valid email or phone number." });
  const users = await User.find({ $or: or }).select("name email phone isVerified isBanned").limit(2).lean();
  if (users.length !== 1) {
    throw new ApplicationError(404, "USER_NOT_FOUND", "No single account matches. The new owner must have their own verified account in the app.", { contact: "No matching account." });
  }
  const u = users[0];
  if (excludeUserId && String(u._id) === String(excludeUserId)) throw new ApplicationError(400, "INVALID", "You already own this organization.", { contact: "That's you." });
  if (!u.isVerified || u.isBanned) throw new ApplicationError(400, "USER_NOT_ELIGIBLE", "That account can't take over an organization. It must be verified and in good standing.", { contact: "Account not eligible." });
  return u;
}

async function startOwnershipTransfer(user, orgId, body = {}) {
  const { org } = await members.requireOrgPermission(user._id, orgId, "ownership.transfer");
  const target = await findTargetUser(body.contact, { excludeUserId: user._id });
  const note = str(body.note, 500);
  try {
    const r = await Request.create({
      type: "ownership_transfer",
      status: "awaiting_acceptance",
      form: isBloodBank(org) ? BLOOD_FORM : 1,
      organizationId: org._id,
      requestedBy: user._id,
      requestedByName: nameOf(user),
      targetUserId: target._id,
      targetName: target.name || "",
      data: { note, formerOwnerStays: body.formerOwnerStays !== false },
      history: [ev("started", { type: "user", id: user._id, name: nameOf(user) }, { target: target.name })],
    });
    await tell(target._id, "You've been asked to take over an organization", `${nameOf(user)} wants to transfer ${orgName(org)} to you. Open the app to accept or decline.`, `/organization/request/${r._id}`);
    await feed(r, r.history[0]);
    return memberView(r.toObject(), org, { viewerId: user._id });
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "ALREADY_OPEN", "An ownership transfer is already in progress for this organization.");
    throw err;
  }
}

/** Transfers waiting for this person to accept. */
async function incomingForUser(user) {
  const list = await oldRecords.withoutOld(await Request.find({ targetUserId: user._id, status: { $in: ["awaiting_acceptance", "submitted"] } }).sort({ createdAt: -1 }).lean(), (r) => r.organizationId);
  const orgs = await Organization.find({ _id: { $in: list.map((r) => r.organizationId) } }).lean();
  return list.map((r) => memberView(r, orgs.find((o) => String(o._id) === String(r.organizationId)), { viewerId: user._id }));
}

async function acceptOwnershipTransfer(user, id, body = {}, { now = Date.now() } = {}) {
  const { r, org, asTarget } = await loadForUser(user, id);
  if (!asTarget || r.type !== "ownership_transfer") throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  if (r.status !== "awaiting_acceptance") throw new ApplicationError(409, "NOT_OPEN", "This transfer isn't waiting for you.");
  if (body.revision !== undefined && Number(body.revision) !== r.revision) throw new ApplicationError(409, "STALE", "This request changed. Reload it.");
  const rep = v.validateRepresentative({ fullName: body.fullName, designation: body.designation, cnic: body.cnic });
  const errors = { ...rep.errors };
  for (const k of ["fullName", "designation", "cnic"]) if (!rep.value[k]) errors[k] = errors[k] || "Required.";
  if (body.declarationAccepted !== true) errors.declarationAccepted = "Confirm the declaration.";
  if (Object.keys(errors).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", errors);
  const missing = missingFiles(r);
  if (missing.length) throw new ApplicationError(400, "INCOMPLETE", "Upload the required documents first.", { missing });
  const next = await commit(r, { status: "awaiting_acceptance" }, {
    $set: {
      status: "submitted",
      submittedAt: new Date(now),
      "data.newOwner": { fullName: rep.value.fullName, designation: rep.value.designation, cnic: rep.value.cnic },
    },
    $push: { history: ev("accepted", { type: "user", id: user._id, name: nameOf(user) }) },
  });
  await notifyReviewers("Ownership transfer to review", `${nameOf(user)} accepted ownership of ${orgName(org)}.`, `/organization-requests/${r._id}`);
  if (r.requestedBy) await tell(r.requestedBy, "Ownership transfer accepted", `${nameOf(user)} accepted. Our team will review the transfer of ${orgName(org)}.`, "/organization");
  return memberView(next, org, { viewerId: user._id });
}

async function declineOwnershipTransfer(user, id) {
  const { r, org, asTarget } = await loadForUser(user, id);
  if (!asTarget || r.type !== "ownership_transfer") throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  if (r.status !== "awaiting_acceptance") throw new ApplicationError(409, "NOT_OPEN", "This transfer isn't waiting for you.");
  const next = await commit(r, { status: "awaiting_acceptance" }, {
    $set: { status: "declined", open: false },
    $push: { history: ev("declined", { type: "user", id: user._id, name: nameOf(user) }) },
  });
  if (r.requestedBy) await tell(r.requestedBy, "Ownership transfer declined", `${nameOf(user)} declined to take over ${orgName(org)}.`, "/organization");
  return memberView(next, org, { viewerId: user._id });
}

// ---- admin side -----------------------------------------------------------------------------

const ADMIN_TABS = {
  open: { status: "submitted" },
  waiting: { status: { $in: ["draft", "awaiting_acceptance"] } },
  awaiting_approval: { status: "submitted", "review.approval.requestedBy": { $ne: null } },
  closed: { status: { $in: ["approved", "rejected", "cancelled", "declined"] } },
};

async function adminList({ tab = "open", type = "", page = 1, limit = 25 } = {}) {
  const current = { organizationId: { $nin: await oldRecords.ids() } };
  const filter = { ...(ADMIN_TABS[tab] || ADMIN_TABS.open), ...current };
  if (Request.REQUEST_TYPES.includes(type)) filter.type = type;
  const p = Math.max(1, Number(page) || 1);
  const l = Math.min(100, Math.max(1, Number(limit) || 25));
  const [items, total, counts] = await Promise.all([
    Request.find(filter).sort({ submittedAt: 1, createdAt: 1 }).skip((p - 1) * l).limit(l).lean(),
    Request.countDocuments(filter),
    Promise.all(Object.entries(ADMIN_TABS).map(async ([k, f]) => [k, await Request.countDocuments({ ...f, ...current })])),
  ]);
  const orgs = await Organization.find({ _id: { $in: items.map((r) => r.organizationId) } }).select("type legalName tradingName status").lean();
  return {
    items: items.map((r) => {
      const o = orgs.find((x) => String(x._id) === String(r.organizationId));
      return {
        id: String(r._id),
        type: r.type,
        status: r.status,
        organizationName: orgName(o),
        organizationType: o ? o.type : "",
        organizationStatus: o ? o.status : null,
        requestedByName: r.requestedByName,
        targetName: r.targetName,
        approvalProposedBy: r.review && r.review.approval && r.review.approval.requestedByName ? r.review.approval.requestedByName : "",
        sentBack: !!(r.review && r.review.sentBack && r.review.sentBack.by),
        submittedAt: r.submittedAt,
        createdAt: r.createdAt,
      };
    }),
    total,
    page: p,
    limit: l,
    counts: Object.fromEntries(counts),
  };
}

async function adminGet(id) {
  return adminView(await load(id));
}

async function adminFileLink(admin, id, fileId) {
  const r = await load(id);
  const f = (r.files || []).find((x) => String(x._id) === String(fileId));
  if (!f) throw new ApplicationError(404, "NOT_FOUND", "Document not found.");
  if (f.status === "erased") throw new ApplicationError(410, "ERASED", "This picture was deleted after the decision, to protect the person's identity.");
  const link = await require("./documentAccess").issue(f, { type: "admin", id: admin._id }, { organizationId: r.organizationId, documentId: f._id, label: f.kind });
  await Request.updateOne({ _id: r._id }, { $push: { history: ev("document_viewed", { type: "admin", id: admin._id, name: nameOf(admin) }, { kind: f.kind }) } });
  return link;
}

/** An admin starts an ownership transfer, for an organization whose owner is gone. */
async function adminStartOwnershipTransfer(admin, orgId, body = {}) {
  if (!isId(orgId)) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  const org = await Organization.findById(orgId).lean();
  if (!org || !["verified", "suspended"].includes(org.status) || (await oldRecords.isOld(org._id))) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  const note = str(body.note, 500);
  if (note.length < 10) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { note: "Say why the platform is starting this transfer (at least 10 characters)." });
  const target = await findTargetUser(body.contact);
  try {
    const r = await Request.create({
      type: "ownership_transfer",
      status: "awaiting_acceptance",
      form: isBloodBank(org) ? BLOOD_FORM : 1,
      organizationId: org._id,
      requestedByAdmin: admin._id,
      requestedByName: nameOf(admin),
      targetUserId: target._id,
      targetName: target.name || "",
      data: { note, formerOwnerStays: false },
      history: [ev("started", { type: "admin", id: admin._id, name: nameOf(admin) }, { target: target.name })],
    });
    await auditLog(admin, `Started an ownership transfer of ${orgName(org)} to ${target.name}`);
    await tell(target._id, "You've been asked to take over an organization", `Our team asked you to take over ${orgName(org)}. Open the app to accept or decline.`, `/organization/request/${r._id}`);
    await feed(r, r.history[0]);
    return adminView(r.toObject());
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "ALREADY_OPEN", "An ownership transfer is already in progress for this organization.");
    throw err;
  }
}

async function adminApprove(admin, id, body = {}, { now = Date.now() } = {}) {
  const r = await load(id);
  if (body.revision !== undefined && Number(body.revision) !== r.revision) throw new ApplicationError(409, "STALE", "This request changed since you opened it. Reload it.");
  if (r.status !== "submitted") throw new ApplicationError(409, "NOT_OPEN", "Only a submitted request can be approved.");
  await requireNoConflict(admin, { organizationId: r.organizationId, userIds: [r.requestedBy, r.targetUserId] });
  if (r.type === "licence_renewal") return approveRenewal(admin, r, body, now);
  if (r.type === "new_branch") return approveNewBranch(admin, r, body, now);
  return approveTransfer(admin, r, body, now);
}

async function approveRenewal(admin, r, body, now) {
  const method = str(body.method, 40);
  const reference = str(body.reference, 120);
  const fields = {};
  if (!rc.PBTA_METHODS.includes(method)) fields.method = "Say how the renewed licence was confirmed with the licensing authority.";
  if (body.documentMatches !== true) fields.documentMatches = "Confirm the uploaded copy matches the details.";
  if (Object.keys(fields).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", fields);
  const org = await Organization.findById(r.organizationId).lean();
  const branch = await Branch.findById(r.branchId).lean();
  if (!org || !branch) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  const d = r.data || {};
  if (!rc.methodsFor(org.type).includes(method)) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { method: "Choose a method from the list." });
  if (!d.expiryDate || d.expiryDate <= v.pktToday(now)) throw new ApplicationError(400, "LICENCE_EXPIRED", "The renewed licence has already expired.");
  const authority = config.licensingAuthorityFor(branch.address.province, org.type);
  const key = `${authority.code}:${v.normalizeKey(d.number)}`;
  await oldRecords.release({ licenceKey: key });
  if (await Branch.exists({ _id: { $ne: branch._id }, dedupeActive: true, "licence.key": key })) {
    throw new ApplicationError(409, "DUPLICATE_LICENCE", "Another organization's branch holds this licence number.");
  }
  const approved = ev("approved", { type: "admin", id: admin._id, name: nameOf(admin) }, { method });
  const save = async (session) => {
    await Branch.updateOne(
      { _id: branch._id },
      {
        $set: {
          "licence.number": d.number,
          "licence.key": key,
          "licence.issueDate": d.issueDate,
          "licence.expiryDate": d.expiryDate,
          "licence.authorityCode": authority.code,
          "licence.authorityName": authority.name,
          expiryWarnedFor: "",
        },
      },
      { session },
    );
    const done = await commit(r, { status: "submitted" }, {
      $set: {
        status: "approved",
        open: false,
        "review.checks": { licence: { result: "passed", method, reference, by: admin._id, byName: nameOf(admin), at: new Date(now) } },
        "review.decidedAt": new Date(now),
        "review.decidedBy": admin._id,
        "review.decidedByName": nameOf(admin),
      },
      $push: { history: approved },
    }, session);
    if (session) await require("../bloodBank/profile").licenceRenewed(session, branch, d);
    return done;
  };
  let next;
  try {
    // Blood Bank: the licence, the branch's profile and the decision are saved together.
    next = isBloodBank(org) ? await require("../bloodBank/transaction").run(save) : await save(null);
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "DUPLICATE_LICENCE", "Another organization's branch holds this licence number.");
    throw err;
  }
  if (isBloodBank(org)) await feed(next, approved);
  // Only a suspension caused by the licence lifts on its own; any other stays.
  let reinstated = false;
  if (org.status === "suspended" && org.suspension && org.suspension.code === "licence_expired") {
    const hasOwner = await Membership.exists({ organizationId: org._id, role: "owner", status: "active" });
    if (hasOwner) {
      const done = await Organization.findOneAndUpdate(
        { _id: org._id, status: "suspended", "suspension.code": "licence_expired" },
        { $set: { status: "verified", suspension: { reason: "", code: "", at: null, by: null } } },
      );
      reinstated = !!done;
    }
  }
  await afterOrganizationChange(org, admin, reinstated ? "reinstated_after_renewal" : "licence_renewed", { number: d.number, expiryDate: d.expiryDate }, now);
  await auditLog(admin, `Approved the licence renewal of ${orgName(org)} (${d.number}, expires ${d.expiryDate})`);
  await members.notifyMembers(org._id, {
    title: reinstated ? "Your blood bank is active again" : "Licence renewal approved",
    message: reinstated
      ? `The renewed licence for ${orgName(org)} was approved and the blood bank is live again.`
      : `The renewed licence for ${orgName(org)} (valid until ${d.expiryDate}) was approved.`,
    link: `/organization/request/${r._id}`,
  });
  return adminView(next);
}

async function approveTransfer(admin, r, body, now) {
  if (body.identityVerified !== true) {
    throw new ApplicationError(400, "INVALID", "Some details need fixing.", { identityVerified: "Confirm the CNIC matches the new owner's details." });
  }
  const missing = missingFiles(r);
  if (missing.length) throw new ApplicationError(400, "INCOMPLETE", "Required documents are missing.", { missing });
  const target = await User.findById(r.targetUserId).select("name isVerified isBanned").lean();
  if (!target || !target.isVerified || target.isBanned) throw new ApplicationError(409, "USER_NOT_ELIGIBLE", "The new owner's account is no longer eligible.");
  const approval = r.review && r.review.approval;
  if (twoPersonApproval()) {
    if (!approval || !approval.requestedBy) {
      const next = await commit(r, { status: "submitted" }, {
        $set: { "review.approval": { requestedBy: admin._id, requestedByName: nameOf(admin), requestedAt: new Date(now) } },
        $push: { history: ev("approval_proposed", { type: "admin", id: admin._id, name: nameOf(admin) }) },
      });
      await auditLog(admin, `Proposed approving an ownership transfer; waiting for a second admin`);
      await notifyReviewers("Ownership transfer needs a second admin", `${nameOf(admin)} proposed approving an ownership transfer.`, `/organization-requests/${r._id}`);
      return adminView(next);
    }
    if (String(approval.requestedBy) === String(admin._id)) throw new ApplicationError(403, "SAME_ADMIN", "A different admin must confirm this transfer.");
    const back = r.review.sentBack;
    if (back && back.by && String(back.by) !== String(admin._id) && admin.role !== "platform_admin") {
      throw new ApplicationError(403, "SENT_BACK", `${back.byName || "Another admin"} sent this back. Only they or a platform admin can confirm it now.`);
    }
  }
  const org = await Organization.findById(r.organizationId).lean();
  const formerOwners = await Membership.find({ organizationId: org._id, role: "owner", status: "active" }).lean();
  // The new owner's membership (re-activated if they were a member before).
  await Membership.findOneAndUpdate(
    { userId: r.targetUserId, organizationId: org._id },
    { $set: { role: "owner", status: "active", branchIds: [], branchRoles: [], revokedAt: null, revokedReason: "" } },
    { upsert: true, setDefaultsOnInsert: true },
  );
  for (const m of formerOwners) {
    if (String(m.userId) === String(r.targetUserId)) continue;
    if (r.data && r.data.formerOwnerStays) await Membership.updateOne({ _id: m._id }, { $set: { role: "manager", branchIds: [], branchRoles: [] } });
    else await Membership.updateOne({ _id: m._id }, { $set: { status: "revoked", revokedAt: new Date(now), revokedReason: "ownership_transferred" } });
  }
  // The public listing belongs to the new owner (notifications follow).
  const BloodBank = require("../../models/bankModel");
  await require("./listing").listingModelFor(org.type).updateMany({ organizationId: org._id }, { $set: { user: r.targetUserId } });
  let reinstated = false;
  if (org.status === "suspended" && org.suspension && org.suspension.code === "owner_left") {
    const branch = await mainBranchOf(org._id);
    if (branch && branch.licence && branch.licence.expiryDate > v.pktToday(now)) {
      const done = await Organization.findOneAndUpdate(
        { _id: org._id, status: "suspended", "suspension.code": "owner_left" },
        { $set: { status: "verified", suspension: { reason: "", code: "", at: null, by: null } } },
      );
      reinstated = !!done;
    }
  }
  const proposedBy = approval && approval.requestedByName ? approval.requestedByName : "";
  const next = await commit(r, { status: "submitted" }, {
    $set: {
      status: "approved",
      open: false,
      "review.decidedAt": new Date(now),
      "review.decidedBy": admin._id,
      "review.decidedByName": proposedBy ? `${proposedBy} and ${nameOf(admin)}` : nameOf(admin),
    },
    $push: { history: ev("approved", { type: "admin", id: admin._id, name: nameOf(admin) }, proposedBy ? { proposedBy } : {}) },
  });
  await afterOrganizationChange(org, admin, "ownership_transferred", { to: target.name, reinstated }, now);
  await auditLog(admin, `Approved the ownership transfer of ${orgName(org)} to ${target.name}${proposedBy ? `, proposed by ${proposedBy}` : ""}`);
  await tell(r.targetUserId, "You now own this organization", `You are now the owner of ${orgName(org)}.`, "/organization");
  for (const m of formerOwners) {
    if (String(m.userId) !== String(r.targetUserId)) {
      await tell(m.userId, "Ownership transferred", `${orgName(org)} now belongs to ${target.name}.`, "/organization");
    }
  }
  return adminView(next);
}

/** Keeps the listing in step and writes the change into the organization's history. */
async function afterOrganizationChange(org, admin, type, data, now) {
  const app = org.applicationId ? await Application.findById(org.applicationId).lean() : null;
  if (!app) return;
  await require("./listing").syncListing(app, { now }).catch((e) => console.error("listing sync failed:", e.message));
  try {
    await require("../../models/organizationEventModel").create({
      applicationId: app._id,
      organizationId: org._id,
      actorType: "admin",
      actorId: admin._id,
      type,
      data: { ...data, by: nameOf(admin) },
    });
  } catch (_) { /* history is best effort */ }
}

async function adminReject(admin, id, body = {}, { now = Date.now() } = {}) {
  const r = await load(id);
  if (body.revision !== undefined && Number(body.revision) !== r.revision) throw new ApplicationError(409, "STALE", "This request changed since you opened it. Reload it.");
  if (!["submitted", "awaiting_acceptance", "draft"].includes(r.status)) throw new ApplicationError(409, "NOT_OPEN", "This request is already closed.");
  const note = str(body.note, 1000);
  if (note.length < 10) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { note: "Explain the decision (at least 10 characters). The requester sees it." });
  const org = await Organization.findById(r.organizationId).lean();
  const next = await commit(r, { status: r.status }, {
    $set: { status: "rejected", open: false, "review.note": note, "review.decidedAt": new Date(now), "review.decidedBy": admin._id, "review.decidedByName": nameOf(admin) },
    $push: { history: ev("rejected", { type: "admin", id: admin._id, name: nameOf(admin) }) },
  });
  await auditLog(admin, `Rejected the ${r.type.replace("_", " ")} of ${orgName(org)}: ${note}`);
  const label = { licence_renewal: "Licence renewal", ownership_transfer: "Ownership transfer", new_branch: "New branch" }[r.type] || "Request";
  if (r.requestedBy) await tell(r.requestedBy, `${label} not approved`, note, `/organization/request/${r._id}`);
  if (r.targetUserId) await tell(r.targetUserId, `${label} not approved`, note, `/organization/request/${r._id}`);
  return adminView(next);
}

/** The second admin doesn't agree with a proposed ownership transfer. As review.sendBack. */
async function adminSendBack(admin, id, body = {}, { now = Date.now() } = {}) {
  const r = await load(id);
  if (body.revision !== undefined && Number(body.revision) !== r.revision) throw new ApplicationError(409, "STALE", "This request changed since you opened it. Reload it.");
  const a = r.review && r.review.approval;
  if (r.status !== "submitted" || !a || !a.requestedBy) throw new ApplicationError(409, "NO_APPROVAL_PENDING", "No approval is waiting.");
  if (String(a.requestedBy) === String(admin._id)) throw new ApplicationError(403, "SAME_ADMIN", "You proposed this approval. Withdraw it instead.");
  await requireNoConflict(admin, { organizationId: r.organizationId, userIds: [r.requestedBy, r.targetUserId] });
  const reason = str(body.reason, 1000);
  if (reason.length < 10) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { reason: "Say what should be looked at again (at least 10 characters)." });
  const next = await commit(r, { status: "submitted" }, {
    $set: { "review.approval": { requestedBy: null, requestedByName: "", requestedAt: null }, "review.sentBack": { by: admin._id, byName: nameOf(admin), at: new Date(now), reason } },
    $push: { history: ev("approval_sent_back", { type: "admin", id: admin._id, name: nameOf(admin) }, { reason }) },
  });
  await auditLog(admin, `Sent back an ownership transfer: ${reason}`);
  await notifyReviewers("An ownership transfer was sent back", `${nameOf(admin)} didn't confirm it. ${a.requestedByName} needs to look again.`, `/organization-requests/${r._id}`);
  return adminView(next);
}

async function adminCancelApproval(admin, id) {
  const r = await load(id);
  const a = r.review && r.review.approval;
  if (!a || !a.requestedBy) throw new ApplicationError(409, "NO_APPROVAL_PENDING", "No approval is waiting.");
  if (String(a.requestedBy) !== String(admin._id) && admin.role !== "platform_admin") throw new ApplicationError(403, "NOT_ALLOWED", "Only the admin who proposed it can withdraw it.");
  const next = await commit(r, { status: "submitted" }, {
    $set: { "review.approval": { requestedBy: null, requestedByName: "", requestedAt: null } },
    $push: { history: ev("approval_withdrawn", { type: "admin", id: admin._id, name: nameOf(admin) }) },
  });
  return adminView(next);
}


// ---- new branch (F5) -------------------------------------------------------------------------

const BRANCH_FIELDS = ["name", "phone", "province", "city", "fullAddress", "location", "open24h", "openMinutes", "closeMinutes", "operatingDays"];
const LICENCE_FIELDS = ["number", "issueDate", "expiryDate"];

/**
 * Validates what was sent, merged over what the draft already holds. With requireAll,
 * everything needed to review the branch must be there. Error keys are the field names.
 */
function validateNewBranch(body, current, org, now, { requireAll }) {
  const inBranch = {};
  const inLicence = {};
  const src = body || {};
  for (const k of BRANCH_FIELDS) if (src.branch && k in src.branch) inBranch[k] = src.branch[k];
  for (const k of LICENCE_FIELDS) if (src.licence && k in src.licence) inLicence[k] = src.licence[k];
  const br = v.validateBranch(inBranch);
  const branch = { ...((current && current.branch) || {}), ...br.value };
  const lic = v.validateLicence(inLicence, { province: branch.province, type: org.type, now });
  const licence = { ...((current && current.licence) || {}), ...lic.value };
  const errors = { ...br.errors, ...lic.errors };
  let extra = {};
  if (isBloodBank(org)) {
    const sv = bloodBank.validateServices(src.services);
    const dr = bloodBank.validateDoctor(src.doctor);
    const kind = bloodBank.validateLicenceKind(src.licence);
    Object.assign(errors, sv.errors, dr.errors, kind.errors);
    Object.assign(licence, kind.value);
    extra = { services: { ...((current && current.services) || {}), ...sv.value }, doctor: { ...((current && current.doctor) || {}), ...dr.value } };
    if (requireAll) for (const m of bloodBank.missingServices(extra.services, extra.doctor)) errors[m.field] = errors[m.field] || `${m.message} is required.`;
  }
  if (requireAll) {
    const need = (k, label) => { if (branch[k] === undefined || branch[k] === null || branch[k] === "") errors[k] = errors[k] || `${label} is required.`; };
    need("name", "Branch name"); need("phone", "Branch phone"); need("province", "Province"); need("city", "City"); need("fullAddress", "Address");
    if (!branch.location) errors.location = errors.location || "Place the map pin on the branch.";
    if (!branch.open24h && (branch.openMinutes == null || branch.closeMinutes == null)) errors.openMinutes = errors.openMinutes || "Give the opening hours, or mark it open 24 hours.";
    if (!branch.operatingDays || !branch.operatingDays.length) errors.operatingDays = errors.operatingDays || "Choose the days it is open.";
    for (const [k, label] of [["number", "Licence number"], ["issueDate", "Issue date"], ["expiryDate", "Expiry date"]]) if (!licence[k]) errors[k] = errors[k] || `${label} is required.`;
    // The licence must still be valid on the day it is sent.
    if (licence.expiryDate && licence.expiryDate <= v.pktToday(now)) errors.expiryDate = "This licence has expired.";
  }
  if (Object.keys(errors).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", errors);
  return { branch, licence, ...extra };
}

async function requireUnlimitedManager(user, orgId) {
  const { org, membership } = await members.requireOrgPermission(user._id, orgId, "branch.manage");
  if ((membership.branchIds || []).length) throw new ApplicationError(403, "NOT_ALLOWED", "Only the owner or a manager of every branch can add a branch.");
  if (org.status !== "verified") throw new ApplicationError(423, "ORGANIZATION_SUSPENDED", "You can add branches once the organization is active again.");
  return { org, membership };
}

async function startNewBranch(user, orgId, body = {}, { now = Date.now() } = {}) {
  const { org } = await requireUnlimitedManager(user, orgId);
  const data = validateNewBranch(body, null, org, now, { requireAll: false });
  await checkCity(data.branch, null);
  try {
    const r = await Request.create({
      type: "new_branch",
      status: "draft",
      organizationId: org._id,
      requestedBy: user._id,
      requestedByName: nameOf(user),
      data,
      history: [ev("started", { type: "user", id: user._id, name: nameOf(user) })],
    });
    await feed(r, r.history[0]);
    return memberView(r.toObject(), org, { viewerId: user._id });
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "ALREADY_OPEN", "A new branch is already being prepared or reviewed. Finish or cancel it first.");
    throw err;
  }
}

async function updateNewBranch(user, r, org, body, now) {
  if (r.status !== "draft") throw new ApplicationError(409, "NOT_EDITABLE", "This request can't be changed now.");
  await requireUnlimitedManager(user, r.organizationId);
  if (body.revision !== undefined && Number(body.revision) !== r.revision) throw new ApplicationError(409, "STALE", "This request changed elsewhere. Reload it.");
  const data = validateNewBranch(body, r.data, org, now, { requireAll: false });
  await checkCity(data.branch, r.data && r.data.branch);
  const next = await commit(r, { status: "draft" }, { $set: { "data.branch": data.branch, "data.licence": data.licence, ...(data.services ? { "data.services": data.services, "data.doctor": data.doctor } : {}) } });
  return memberView(next, org, { viewerId: user._id });
}

function licenceKeyFor(org, data) {
  const authority = config.licensingAuthorityFor(data.branch.province, org.type);
  return { authority, key: `${authority.code}:${v.normalizeKey(data.licence.number)}` };
}

async function submitNewBranch(user, r, org, body, now) {
  if (r.status !== "draft") throw new ApplicationError(409, "NOT_EDITABLE", "This request can't be sent now.");
  await requireUnlimitedManager(user, r.organizationId);
  if (body.revision !== undefined && Number(body.revision) !== r.revision) throw new ApplicationError(409, "STALE", "This request changed elsewhere. Reload it.");
  const data = validateNewBranch({}, r.data, org, now, { requireAll: true });
  const missing = missingFiles(r);
  if (missing.length) throw new ApplicationError(400, "INCOMPLETE", "Upload the licence for the new branch first.", { missing });
  const { key } = licenceKeyFor(org, data);
  await oldRecords.release({ licenceKey: key });
  if (await Branch.exists({ dedupeActive: true, "licence.key": key })) {
    throw new ApplicationError(409, "DUPLICATE_LICENCE", "This licence is already registered to a branch.", { number: "Already registered." });
  }
  const apps = require("./applications");
  const addrKey = apps.addressKey(data.branch.fullAddress, data.branch.city);
  const raw = await apps.reviewFlagsFor({ ...data.branch }, addrKey).catch(() => []);
  // The organization's own branches aren't duplicates of each other.
  const related = await Branch.find({ _id: { $in: raw.filter((f) => f.relatedBranchId).map((f) => f.relatedBranchId) } }).select("organizationId").lean();
  const flags = raw.filter((f) => !f.relatedBranchId || !related.some((b) => String(b._id) === String(f.relatedBranchId) && String(b.organizationId) === String(org._id)));
  const next = await commit(r, { status: "draft" }, {
    $set: { status: "submitted", submittedAt: new Date(now), "data.flags": flags },
    $push: { history: ev("submitted", { type: "user", id: user._id, name: nameOf(user) }) },
  });
  await notifyReviewers("New branch to check", `${orgName(org)} wants to add ${data.branch.name} in ${data.branch.city}.`, `/organization-requests/${r._id}`);
  return memberView(next, org, { viewerId: user._id });
}

async function flagsView(flags) {
  if (!flags.length) return [];
  const ids = flags.map((f) => f.relatedBranchId).filter(Boolean);
  const branches = ids.length ? await Branch.find({ _id: { $in: ids } }).select("name address organizationId status").lean() : [];
  const orgs = branches.length ? await Organization.find({ _id: { $in: branches.map((b) => b.organizationId) } }).select("legalName tradingName").lean() : [];
  return flags.map((f) => {
    const b = branches.find((x) => String(x._id) === String(f.relatedBranchId));
    const o = b && orgs.find((x) => String(x._id) === String(b.organizationId));
    return {
      code: f.code,
      detail: f.detail,
      related: b ? { branchName: b.name, address: `${b.address.fullAddress}, ${b.address.city}`, organizationName: orgName(o), status: b.status } : null,
    };
  });
}

/** The short video call at a new blood bank branch, as the admin recorded it. */
function branchVideo(body, now) {
  const b = body || {};
  const at = new Date(b.at || "");
  const fields = {};
  if (Number.isNaN(at.getTime()) || at.getTime() > now || at.getTime() < now - 60 * 24 * 3600 * 1000) fields.videoAt = "Say when the call took place, in the last 60 days.";
  if (!rc.VIDEO_METHODS.includes(b.method)) fields.videoMethod = "Choose how the call took place.";
  if (b.atBranch !== true || b.originalLicence !== true) fields.videoConfirmations = "Confirm the call was at the branch and showed the original licence.";
  if (Object.keys(fields).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", fields);
  return { result: "passed", at, method: b.method, atBranch: true, originalLicence: true };
}

async function approveNewBranch(admin, r, body, now) {
  const method = str(body.method, 40);
  const reference = str(body.reference, 120);
  const fields = {};
  if (!rc.PBTA_METHODS.includes(method)) fields.method = "Say how the licence was confirmed with the licensing authority.";
  if (body.documentMatches !== true) fields.documentMatches = "Confirm the uploaded licence matches the details.";
  if (body.locationVerified !== true) fields.locationVerified = "Confirm the address and map pin match the licence.";
  if (Object.keys(fields).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", fields);
  const org = await Organization.findById(r.organizationId).lean();
  if (org && !rc.methodsFor(org.type).includes(method)) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { method: "Choose a method from the list." });
  if (!org) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  if (org.status !== "verified") throw new ApplicationError(409, "ORGANIZATION_NOT_ACTIVE", "The organization isn't active. Resolve that first.");
  const video = isBloodBank(org) ? branchVideo(body.video, now) : null;
  const d = r.data || {};
  if (!d.licence || !d.licence.expiryDate || d.licence.expiryDate <= v.pktToday(now)) throw new ApplicationError(400, "LICENCE_EXPIRED", "The licence has expired.");
  const { authority, key } = licenceKeyFor(org, d);
  const apps = require("./applications");
  const approved = ev("approved", { type: "admin", id: admin._id, name: nameOf(admin) }, { method });
  let branch = null;
  const save = async (session) => {
    [branch] = await Branch.create([{
      organizationId: org._id,
      status: "active",
      isMain: false,
      name: d.branch.name,
      phone: d.branch.phone,
      address: { province: d.branch.province, city: d.branch.city, fullAddress: d.branch.fullAddress, key: apps.addressKey(d.branch.fullAddress, d.branch.city) },
      location: d.branch.location,
      open24h: !!d.branch.open24h,
      openMinutes: d.branch.open24h ? null : d.branch.openMinutes,
      closeMinutes: d.branch.open24h ? null : d.branch.closeMinutes,
      operatingDays: d.branch.operatingDays || [],
      licence: { number: d.licence.number, key, authorityCode: authority.code, authorityName: authority.name, issueDate: d.licence.issueDate, expiryDate: d.licence.expiryDate },
      dedupeActive: true,
      requestId: r._id,
    }], { session });
    const done = await commit(r, { status: "submitted" }, {
      $set: {
        status: "approved",
        open: false,
        branchId: branch._id,
        "review.checks": {
          licence: { result: "passed", method, reference, by: admin._id, byName: nameOf(admin), at: new Date(now) },
          location: { result: "passed", by: admin._id, byName: nameOf(admin), at: new Date(now) },
          ...(video ? { video: { ...video, by: admin._id, byName: nameOf(admin) } } : {}),
        },
        "review.decidedAt": new Date(now),
        "review.decidedBy": admin._id,
        "review.decidedByName": nameOf(admin),
      },
      $push: { history: approved },
    }, session);
    if (video) await require("../bloodBank/profile").createFor(session, branch, { services: d.services, doctor: d.doctor, licenceKind: d.licence.kind });
    return done;
  };
  let next;
  try {
    // A blood bank branch, its profile and the decision are saved together.
    next = video ? await require("../bloodBank/transaction").run(save) : await save(null);
  } catch (err) {
    if (!video && branch) await Branch.deleteOne({ _id: branch._id }); // someone else decided first
    if (err && err.code === 11000) throw new ApplicationError(409, "DUPLICATE_LICENCE", "This licence is already registered to a branch.");
    throw err;
  }
  if (video) await feed(next, approved);
  await require("./listing").syncOrganization(org._id, { now }).catch((e) => console.error("listing sync failed:", e.message));
  await auditLog(admin, `Approved a new branch for ${orgName(org)}: ${d.branch.name}, ${d.branch.city} (licence ${d.licence.number})`);
  await members.notifyMembers(org._id, {
    title: "New branch approved",
    message: `${d.branch.name} is verified and now listed for people searching for blood.`,
    link: `/organization/org/${org._id}`,
  });
  return adminView(next);
}

/** Saves a draft request of any type the member can edit. */
async function updateRequest(user, id, body = {}, { now = Date.now() } = {}) {
  const r = await load(id);
  if (r.type === "new_branch") {
    const { org } = await loadForUser(user, id, "branch.manage");
    return updateNewBranch(user, r, org, body, now);
  }
  return updateLicenceRenewal(user, id, body, { now });
}

/** Sends a draft request of any type for review. */
async function submitRequest(user, id, body = {}, { now = Date.now() } = {}) {
  const r = await load(id);
  if (r.type === "new_branch") {
    const { org } = await loadForUser(user, id, "branch.manage");
    return submitNewBranch(user, r, org, body, now);
  }
  return submitLicenceRenewal(user, id, body, { now });
}

module.exports = {
  FILE_KINDS,
  startNewBranch,
  updateRequest,
  submitRequest,
  ADMIN_TABS,
  listForOrganization,
  getForUser,
  startLicenceRenewal,
  updateLicenceRenewal,
  submitLicenceRenewal,
  uploadFile,
  fileLinkForUser,
  cancel,
  startOwnershipTransfer,
  incomingForUser,
  acceptOwnershipTransfer,
  declineOwnershipTransfer,
  adminList,
  adminGet,
  adminFileLink,
  adminStartOwnershipTransfer,
  adminApprove,
  adminReject,
  adminCancelApproval,
  adminSendBack,
  setNotifier,
  setAuditWriter,
  findTargetUser,
};
