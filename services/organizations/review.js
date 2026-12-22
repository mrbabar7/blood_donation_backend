// Admin review and verification of organization applications (feature F2).
//
// Who may act: platform staff with the "Approve verification" permission (checked by the
// admin router), and for any change only the reviewer who claimed the application. Every
// rule lives here, on the server. Each action is recorded in the application's history and
// in the admin audit log, and the applicant is notified of anything they need to know.
//
// Application:  submitted -> in_review -> changes_requested -> submitted -> ... -> approved | rejected
// Organization: under_review -> verified | rejected;  verified <-> suspended
const mongoose = require("mongoose");
const Application = require("../../models/organizationApplicationModel");
const Organization = require("../../models/organizationModel");
const Branch = require("../../models/organizationBranchModel");
const Membership = require("../../models/organizationMembershipModel");
const OrgDocument = require("../../models/organizationDocumentModel");
const OrgEvent = require("../../models/organizationEventModel");
const config = require("./config");
const v = require("./validation");
const storage = require("./documentStorage");
const rc = require("./reviewConfig");
const { ApplicationError } = require("./applications");
const listing = require("./listing");

const isId = (x) => mongoose.isValidObjectId(x);
const nameOf = (admin) => String((admin && admin.name) || "Reviewer");
const str = (x, max) => (typeof x === "string" ? x.trim().slice(0, max) : "");

// Injected so tests (and the app) can swap them; both must never block a review action.
let notifyUser = (payload) => require("../../controllers/notificationController").createNotification(payload);
// The public listing follows the organization. A failure here never undoes a decision;
// the daily job syncs every verified or suspended organization again.
async function syncListing(app, now) {
  try {
    await listing.syncListing(app, { now });
  } catch (err) {
    console.error(`[organizations] Couldn't sync the public listing for application ${app._id}:`, err.message);
  }
}

let audit = (entry) => require("../../controllers/admin/auditLogController").writeAuditLog(entry);
function setNotifier(fn) { notifyUser = fn; }
function setAuditWriter(fn) { audit = fn; }

async function record(app, admin, type, data = {}, actorType = "admin") {
  try {
    await OrgEvent.create({
      applicationId: app._id,
      organizationId: app.organizationId || null,
      actorType,
      actorId: admin ? admin._id : null,
      type,
      data: admin ? { ...data, by: nameOf(admin) } : data,
    });
  } catch (err) {
    console.error("organization event log failed:", err.message);
  }
  // The organization's own feed (F3) shows decisions about it, without the reviewer's name.
  if (app.organizationId && ORG_FEED.has(type)) {
    await require("./activity").record({
      organizationId: app.organizationId,
      type: `organization_${type}`,
      actor: admin,
      actorType: admin ? "admin" : "system",
      data: type === "suspended" ? { reason: data.reason === "licence_expired" ? "licence_expired" : "admin" } : type === "licence_expiry_warning" ? { expiryDate: data.expiryDate } : {},
    });
  }
}
const ORG_FEED = new Set(["approved", "suspended", "reinstated", "licence_expiry_warning"]);

function displayName(app) {
  return (app.organization && (app.organization.tradingName || app.organization.legalName)) || (app.type === "ambulance" ? "your ambulance service" : "your blood bank");
}
/** "blood bank" or "ambulance service", for messages. */
function kindOf(app) {
  return app && app.type === "ambulance" ? "ambulance service" : "blood bank";
}

async function tellApplicant(app, title, message) {
  try {
    await notifyUser({
      userId: app.applicantId,
      title,
      message,
      link: `/organization/application/${app._id}`,
      data: { applicationId: String(app._id), screen: "organization_application" },
      critical: true,
    });
  } catch (err) {
    console.error("applicant notification failed:", err.message);
  }
}

async function auditLog(admin, action) {
  try {
    await audit({ actorId: admin._id, actorName: nameOf(admin), action, category: "verification" });
  } catch (err) {
    console.error("audit log failed:", err.message);
  }
}

// ---- loading and guards -----------------------------------------------------------

async function load(id) {
  if (!isId(id)) throw new ApplicationError(404, "NOT_FOUND", "Application not found.");
  const app = await Application.findById(id).lean();
  if (!app || app.status === "draft") throw new ApplicationError(404, "NOT_FOUND", "Application not found.");
  return app;
}

function requireRevision(app, revision) {
  if (revision !== undefined && revision !== null && Number(revision) !== app.revision) {
    throw new ApplicationError(409, "STALE", "This application changed since you opened it. Reload it and try again.");
  }
}

/** Only the reviewer who claimed an application in review may change it. */
function requireMine(app, admin) {
  if (app.status !== "in_review") {
    throw new ApplicationError(409, "NOT_IN_REVIEW", "Claim this application before reviewing it.");
  }
  if (!app.review || String(app.review.assignedTo) !== String(admin._id)) {
    throw new ApplicationError(403, "NOT_ASSIGNED", `${(app.review && app.review.assignedName) || "Another reviewer"} is reviewing this application.`);
  }
}

/** Two-person approval is on unless ORG_TWO_PERSON_APPROVAL=off (for a one-person team). */
const twoPersonApproval = () => String(process.env.ORG_TWO_PERSON_APPROVAL || "on").toLowerCase() !== "off";

/** A staff member can't review an application made from their own user account. */
async function requireNoConflict(app, admin) {
  const email = String((admin && admin.email) || "").toLowerCase();
  if (!email) return;
  const User = require("../../models/userMode");
  const applicant = await User.findById(app.applicantId).select("email").lean();
  if (applicant && String(applicant.email || "").toLowerCase() === email) {
    throw new ApplicationError(403, "CONFLICT_OF_INTEREST", "You can't review an application made from your own account.");
  }
}

const NO_APPROVAL = { "review.approval.requestedBy": null, "review.approval.requestedByName": "", "review.approval.requestedAt": null };

/**
 * Applies an update only if nobody changed the application in between. Any change also
 * withdraws a pending approval proposal, so the second admin always confirms exactly
 * what was proposed (unless `keepApproval`).
 */
async function commit(app, filter, update, { keepApproval = false } = {}) {
  const pending = app.review && app.review.approval && app.review.approval.requestedBy;
  const $set = { ...(update.$set || {}), ...(pending && !keepApproval ? NO_APPROVAL : {}) };
  const next = await Application.findOneAndUpdate(
    { _id: app._id, revision: app.revision, ...filter },
    { ...update, ...(Object.keys($set).length ? { $set } : {}), $inc: { revision: 1 } },
    { new: true, lean: true },
  );
  if (!next) throw new ApplicationError(409, "STALE", "This application changed since you opened it. Reload it and try again.");
  return next;
}

function requiredChecks(app) {
  return Object.entries(rc.CHECKS).filter(([, c]) => c.appliesTo(app)).map(([k]) => k);
}

/** What still stands between this application and approval (empty = can approve). */
function approvalBlockers(app, { now = Date.now() } = {}) {
  const out = [];
  const checks = (app.review && app.review.checks) || {};
  for (const k of requiredChecks(app)) {
    const r = checks[k] && checks[k].result;
    if (r !== "passed") out.push({ code: r === "failed" ? "CHECK_FAILED" : "CHECK_PENDING", check: k, message: `${rc.CHECKS[k].label}: ${r === "failed" ? "failed" : "not checked yet"}` });
  }
  const video = (app.review && app.review.video) || {};
  if (video.status !== "passed") out.push({ code: "VIDEO_NOT_PASSED", message: "Video verification: not passed yet" });
  if (!app.licence || !app.licence.expiryDate || app.licence.expiryDate <= v.pktToday(now)) {
    out.push({ code: "LICENCE_EXPIRED", message: "The licence has expired" });
  }
  return out;
}

// ---- queue ----------------------------------------------------------------------------

const TABS = {
  new: { status: "submitted" },
  in_review: { status: "in_review" },
  waiting: { status: "changes_requested" },
  video: { status: "in_review", "review.video.status": "scheduled" },
  awaiting_approval: { status: "in_review", "review.approval.requestedBy": { $ne: null } },
  approved: { status: "approved" },
  rejected: { status: "rejected" },
  withdrawn: { status: "withdrawn" },
};

function queueRow(app, org) {
  return {
    id: String(app._id),
    type: app.type,
    status: app.status,
    organizationStatus: org ? org.status : null,
    name: app.organization.tradingName || app.organization.legalName,
    legalName: app.organization.legalName,
    city: app.branch.city,
    province: app.branch.province,
    licenceNumber: app.licence.number,
    licenceExpiry: app.licence.expiryDate,
    submittedAt: app.submittedAt,
    resubmittedAt: app.resubmittedAt,
    waitingSince: app.resubmittedAt || app.submittedAt,
    flags: (app.reviewFlags || []).map((f) => f.code),
    reviewer: app.review && app.review.assignedName ? app.review.assignedName : "",
    video: app.review && app.review.video ? { status: app.review.video.status, scheduledAt: app.review.video.scheduledAt } : null,
    decidedAt: app.review ? app.review.decidedAt : null,
  };
}

async function listQueue({ tab = "new", q = "", city = "", type = "", page = 1, limit = 25 } = {}) {
  const and = [];
  if (config.ORGANIZATION_TYPES.includes(type)) and.push({ type });
  let suspendedOnly = false;
  if (tab === "suspended") {
    and.push({ status: "approved" });
    suspendedOnly = true;
  } else if (TABS[tab]) and.push(TABS[tab]);
  else and.push({ status: { $ne: "draft" } });
  if (city) and.push({ "branch.city": String(city).slice(0, 80) });
  const term = str(q, 80);
  if (term) {
    const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    and.push({ $or: [{ "organization.legalName": rx }, { "organization.tradingName": rx }, { "licence.number": rx }, { "branch.city": rx }] });
  }
  if (suspendedOnly) {
    const ids = await Organization.find({ status: "suspended" }).distinct("applicationId");
    and.push({ _id: { $in: ids } });
  } else if (tab === "approved") {
    const ids = await Organization.find({ status: "verified" }).distinct("applicationId");
    and.push({ _id: { $in: ids } });
  }
  const filter = { $and: and };
  const size = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const skip = (Math.max(Number(page) || 1, 1) - 1) * size;
  // Oldest waiting first in the working tabs; newest decisions first elsewhere.
  const working = ["new", "in_review", "waiting", "video"].includes(tab);
  const sort = working ? { resubmittedAt: 1, submittedAt: 1 } : { "review.decidedAt": -1, updatedAt: -1 };
  const [apps, total] = await Promise.all([
    Application.find(filter).sort(sort).skip(skip).limit(size).lean(),
    Application.countDocuments(filter),
  ]);
  const orgs = await Organization.find({ _id: { $in: apps.map((a) => a.organizationId).filter(Boolean) } }).select("status").lean();
  const orgOf = (a) => orgs.find((o) => String(o._id) === String(a.organizationId)) || null;
  return { items: apps.map((a) => queueRow(a, orgOf(a))), total, page: Math.max(Number(page) || 1, 1), limit: size };
}

async function queueCounts() {
  const out = {};
  for (const [k, f] of Object.entries(TABS)) out[k] = await Application.countDocuments(f);
  out.approved = await Organization.countDocuments({ status: "verified", applicationId: { $ne: null } });
  out.suspended = await Organization.countDocuments({ status: "suspended" });
  return out;
}

// ---- detail -----------------------------------------------------------------------------

async function getForAdmin(id, { now = Date.now() } = {}) {
  const app = await load(id);
  const [docs, events, org] = await Promise.all([
    OrgDocument.find({ applicationId: app._id }).sort({ createdAt: 1 }).lean(),
    OrgEvent.find({ applicationId: app._id }).sort({ at: 1 }).limit(500).lean(),
    app.organizationId ? Organization.findById(app.organizationId).lean() : null,
  ]);
  // Who the warnings point at, so the reviewer can compare.
  const relatedIds = (app.reviewFlags || []).map((f) => f.relatedBranchId).filter(Boolean);
  const related = relatedIds.length ? await Branch.find({ _id: { $in: relatedIds } }).select("name address organizationId status").lean() : [];
  const relatedOrgs = related.length
    ? await Organization.find({ _id: { $in: related.map((b) => b.organizationId) } }).select("legalName tradingName status").lean()
    : [];
  const ListingModel = listing.listingModelFor(app.type);
  const listingIds = [
    ...(app.reviewFlags || []).map((f) => f.relatedListingId).filter(Boolean),
    ...(app.legacyListingId ? [app.legacyListingId] : []),
  ];
  const listings = listingIds.length
    ? await ListingModel.find({ _id: { $in: listingIds } }).select("name address phone user organizationId createdAt isVerified").lean()
    : [];
  const listingView = (l) =>
    l ? { id: String(l._id), name: l.name, address: l.address, phone: l.phone, createdAt: l.createdAt, ownListing: String(l.user) === String(app.applicantId), linked: !!l.organizationId } : null;
  const authority = config.licensingAuthorityFor(app.branch.province, app.type);
  const legalForm = v.legalFormOf(app.organization.legalForm);
  return {
    id: String(app._id),
    type: app.type,
    status: app.status,
    revision: app.revision,
    applicantId: String(app.applicantId),
    organization: { ...app.organization, legalFormLabel: legalForm ? legalForm.label : app.organization.legalForm },
    branch: app.branch,
    representative: { ...app.representative, cnic: v.formatCnic(app.representative.cnic) },
    licence: { ...app.licence, authority, expired: !app.licence.expiryDate || app.licence.expiryDate <= v.pktToday(now) },
    documents: docs.map((d) => ({
      id: String(d._id),
      kind: d.kind,
      status: d.status,
      mimeType: d.mimeType,
      bytes: d.bytes,
      originalName: d.originalName,
      uploadedAt: d.createdAt,
      endedAt: d.endedAt || null,
    })),
    reviewFlags: (app.reviewFlags || []).map((f) => {
      const b = related.find((x) => String(x._id) === String(f.relatedBranchId));
      const o = b ? relatedOrgs.find((x) => String(x._id) === String(b.organizationId)) : null;
      return {
        code: f.code,
        detail: f.detail,
        related: b ? { branchName: b.name, address: b.address && b.address.fullAddress, organizationName: o ? o.tradingName || o.legalName : "", status: o ? o.status : b.status } : null,
        listing: f.relatedListingId ? listingView(listings.find((l) => String(l._id) === String(f.relatedListingId))) : null,
      };
    }),
    // The applicant's old listing this application replaces (if they chose one).
    legacyListing: app.legacyListingId ? listingView(listings.find((l) => String(l._id) === String(app.legacyListingId))) : null,
    twoPersonApproval: twoPersonApproval(),
    review: app.review,
    requiredChecks: requiredChecks(app),
    approvalBlockers: approvalBlockers(app, { now }),
    organizationRecord: org
      ? { id: String(org._id), status: org.status, verifiedAt: org.verifiedAt, suspension: org.suspension }
      : null,
    history: events.map((e) => ({ type: e.type, actorType: e.actorType, at: e.at, data: e.data })),
    submittedAt: app.submittedAt,
    resubmittedAt: app.resubmittedAt,
    withdrawnAt: app.withdrawnAt,
  };
}

/** A 5-minute private link to any document of the application. Every view is recorded. */
async function documentLinkForAdmin(admin, id, documentId) {
  const app = await load(id);
  if (!isId(documentId)) throw new ApplicationError(404, "NOT_FOUND", "Document not found.");
  const doc = await OrgDocument.findOne({ _id: documentId, applicationId: app._id }).lean();
  if (!doc) throw new ApplicationError(404, "NOT_FOUND", "Document not found.");
  if (doc.status === "removed" && app.status === "draft") throw new ApplicationError(404, "NOT_FOUND", "Document not found.");
  const link = await require("./documentAccess").issue(doc, { type: "admin", id: admin._id }, {
    organizationId: app.organizationId,
    applicationId: app._id,
    documentId: doc._id,
    label: doc.kind,
  });
  await record(app, admin, "document_viewed", { kind: doc.kind, documentId: doc._id });
  return link;
}

// ---- actions ----------------------------------------------------------------------------

async function claim(admin, id, { revision } = {}) {
  const app = await load(id);
  requireRevision(app, revision);
  if (app.status === "in_review" && String(app.review.assignedTo) === String(admin._id)) return getForAdmin(id);
  if (app.status !== "submitted") {
    if (app.status === "in_review") {
      throw new ApplicationError(409, "ALREADY_CLAIMED", `${app.review.assignedName || "Another reviewer"} is reviewing this application.`);
    }
    throw new ApplicationError(409, "NOT_CLAIMABLE", "Only an application waiting for review can be claimed.");
  }
  await requireNoConflict(app, admin);
  const next = await commit(app, { status: "submitted" }, {
    $set: { status: "in_review", "review.assignedTo": admin._id, "review.assignedName": nameOf(admin), "review.assignedAt": new Date() },
  });
  await record(next, admin, "claimed");
  return getForAdmin(id);
}

/** The claimer, or a platform admin, puts the application back in the queue. */
async function release(admin, id, { revision } = {}) {
  const app = await load(id);
  requireRevision(app, revision);
  if (app.status !== "in_review") throw new ApplicationError(409, "NOT_IN_REVIEW", "This application isn't being reviewed.");
  const mine = String(app.review.assignedTo) === String(admin._id);
  if (!mine && admin.role !== "platform_admin") {
    throw new ApplicationError(403, "NOT_ASSIGNED", "Only the assigned reviewer or a platform admin can release this application.");
  }
  const next = await commit(app, { status: "in_review" }, {
    $set: { status: "submitted", "review.assignedTo": null, "review.assignedName": "", "review.assignedAt": null },
  });
  await record(next, admin, "released", { from: app.review.assignedName });
  return getForAdmin(id);
}

async function setCheck(admin, id, key, body = {}, { now = Date.now() } = {}) {
  const def = rc.CHECKS[key];
  if (!def) throw new ApplicationError(400, "BAD_CHECK", "Unknown check.");
  const app = await load(id);
  requireRevision(app, body.revision);
  requireMine(app, admin);
  if (!def.appliesTo(app)) throw new ApplicationError(400, "NOT_APPLICABLE", "This check doesn't apply to this application.");
  const result = body.result === null ? null : body.result;
  if (![null, "passed", "failed"].includes(result)) throw new ApplicationError(400, "BAD_RESULT", "Choose passed or failed.");
  const note = str(body.note, 1000);
  const method = str(body.method, 40);
  const reference = str(body.reference, 120);
  const fields = {};
  if (result === "failed" && note.length < 5) fields.note = "Say what failed (at least 5 characters).";
  if (def.needsMethod && result === "passed" && !rc.methodsFor(app.type).includes(method)) fields.method = "Say how the licence was confirmed with the licensing authority.";
  if (method && !rc.methodsFor(app.type).includes(method)) fields.method = "Choose a method from the list.";
  if (Object.keys(fields).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", fields);
  if (key.startsWith("licence") && result === "passed" && (!app.licence.expiryDate || app.licence.expiryDate <= v.pktToday(now))) {
    throw new ApplicationError(400, "LICENCE_EXPIRED", "The licence has expired, so this check can't pass.");
  }
  const value = result === null
    ? {}
    : { result, note, method: def.needsMethod ? method : "", reference: def.needsMethod ? reference : "", by: admin._id, byName: nameOf(admin), at: new Date(now) };
  const next = await commit(app, { status: "in_review" }, { $set: { [`review.checks.${key}`]: value } });
  await record(next, admin, "check_recorded", { check: key, result, method: value.method || undefined });
  return getForAdmin(id, { now });
}

async function scheduleVideo(admin, id, body = {}, { now = Date.now() } = {}) {
  const app = await load(id);
  requireRevision(app, body.revision);
  requireMine(app, admin);
  if (app.review.video && app.review.video.status === "passed") {
    throw new ApplicationError(409, "VIDEO_DONE", "The video verification already passed.");
  }
  const at = new Date(body.scheduledAt);
  const method = str(body.method, 40);
  const link = str(body.link, 500);
  const instructions = str(body.instructions, 500);
  const fields = {};
  if (Number.isNaN(at.getTime()) || at.getTime() <= now) fields.scheduledAt = "Choose a time in the future.";
  else if (at.getTime() > now + 60 * 24 * 3600 * 1000) fields.scheduledAt = "Choose a time within the next 60 days.";
  if (!rc.VIDEO_METHODS.includes(method)) fields.method = "Choose how the call will happen.";
  if (link && !/^https:\/\/[^\s]+$/i.test(link)) fields.link = "Use a full https:// link.";
  if (method !== "whatsapp_video" && !link) fields.link = "Add the meeting link.";
  if (Object.keys(fields).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", fields);
  const rescheduled = app.review.video && app.review.video.status !== "not_scheduled";
  const next = await commit(app, { status: "in_review" }, {
    $set: {
      "review.video.status": "scheduled",
      "review.video.scheduledAt": at,
      "review.video.method": method,
      "review.video.link": link,
      "review.video.instructions": instructions,
      "review.video.notes": "",
      "review.video.outcomeAt": null,
      "review.video.confirmations": { originalCnic: false, originalLicence: false, identityMatched: false, atBranch: false },
    },
  });
  await record(next, admin, rescheduled ? "video_rescheduled" : "video_scheduled", { scheduledAt: at, method });
  await auditLog(admin, `${rescheduled ? "Rescheduled" : "Scheduled"} the video verification for ${displayName(app)}`);
  await tellApplicant(next, "Video verification scheduled", `Your verification call for ${displayName(app)} is booked. Open the app for the time and how to join.`);
  return getForAdmin(id, { now });
}

async function recordVideo(admin, id, body = {}, { now = Date.now() } = {}) {
  const app = await load(id);
  requireRevision(app, body.revision);
  requireMine(app, admin);
  if (!app.review.video || app.review.video.status !== "scheduled") {
    throw new ApplicationError(409, "VIDEO_NOT_SCHEDULED", "Schedule the call before recording its outcome.");
  }
  const outcome = body.outcome;
  const notes = str(body.notes, 2000);
  const c = body.confirmations || {};
  const confirmations = Object.fromEntries(rc.VIDEO_CONFIRMATIONS.map((k) => [k, c[k] === true]));
  const fields = {};
  if (!rc.VIDEO_OUTCOMES.includes(outcome)) fields.outcome = "Choose passed, failed or no-show.";
  if (outcome === "passed" && !rc.VIDEO_CONFIRMATIONS.every((k) => confirmations[k])) {
    fields.confirmations = "A passed call needs every confirmation ticked.";
  }
  if (outcome === "failed" && notes.length < 5) fields.notes = "Say why the call failed.";
  if (outcome !== "no_show" && new Date(app.review.video.scheduledAt).getTime() > now + 15 * 60 * 1000) {
    fields.outcome = "The call hasn't happened yet.";
  }
  if (Object.keys(fields).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", fields);
  const next = await commit(app, { status: "in_review", "review.video.status": "scheduled" }, {
    $set: {
      "review.video.status": outcome,
      "review.video.notes": notes,
      "review.video.confirmations": confirmations,
      "review.video.outcomeAt": new Date(now),
      "review.video.by": admin._id,
      "review.video.byName": nameOf(admin),
    },
  });
  await record(next, admin, "video_recorded", { outcome });
  await auditLog(admin, `Recorded the video verification for ${displayName(app)}: ${outcome.replace("_", "-")}`);
  if (outcome === "no_show") {
    await tellApplicant(next, "We missed you on the verification call", `We couldn't reach you for the call about ${displayName(app)}. We'll contact you to book a new time.`);
  }
  return getForAdmin(id, { now });
}

function validCorrections(items) {
  const list = Array.isArray(items) ? items : [];
  const out = [];
  const seen = new Set();
  for (const it of list) {
    const section = it && it.section;
    const field = it && it.field;
    const reason = str(it && it.reason, 300);
    if (!rc.CORRECTABLE[section] || !rc.CORRECTABLE[section].includes(field)) return { error: "Choose items from the list." };
    if (reason.length < 5) return { error: "Give a reason for each item (at least 5 characters)." };
    const key = `${section}.${field}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ section, field, reason });
  }
  if (!out.length) return { error: "Choose at least one item to correct." };
  if (out.length > 30) return { error: "Too many items." };
  return { items: out };
}

async function requestCorrections(admin, id, body = {}, { now = Date.now() } = {}) {
  const app = await load(id);
  requireRevision(app, body.revision);
  requireMine(app, admin);
  const r = validCorrections(body.items);
  if (r.error) throw new ApplicationError(400, "INVALID", r.error, { items: r.error });
  const message = str(body.message, 1000);
  const next = await commit(app, { status: "in_review" }, {
    $set: {
      status: "changes_requested",
      "review.corrections": r.items,
      "review.correctionMessage": message,
      "review.correctionsRequestedAt": new Date(now),
    },
  });
  await record(next, admin, "corrections_requested", { items: r.items });
  await auditLog(admin, `Requested ${r.items.length} correction(s) on the application for ${displayName(app)}`);
  await tellApplicant(next, "Your application needs a few changes", `Our team reviewed ${displayName(app)} and needs ${r.items.length === 1 ? "one item" : `${r.items.length} items`} corrected. Open the app to see what and why.`);
  return getForAdmin(id, { now });
}

/**
 * Approve. With two-person approval (the default) the assigned reviewer proposes approval
 * and a different admin confirms it with confirmApproval; any change in between withdraws
 * the proposal. Without it, the reviewer approves directly.
 */
async function approve(admin, id, body = {}, { now = Date.now() } = {}) {
  const app = await load(id);
  requireRevision(app, body.revision);
  requireMine(app, admin);
  const blockers = approvalBlockers(app, { now });
  if (blockers.length) throw new ApplicationError(400, "NOT_READY", "This application can't be approved yet.", { blockers });
  if (!twoPersonApproval()) return finalizeApproval(app, admin, now);
  if (app.review.approval && app.review.approval.requestedBy) {
    throw new ApplicationError(409, "APPROVAL_PENDING", "Approval is already waiting for a second admin.");
  }
  const next = await commit(app, { status: "in_review" }, {
    $set: { "review.approval.requestedBy": admin._id, "review.approval.requestedByName": nameOf(admin), "review.approval.requestedAt": new Date(now) },
  }, { keepApproval: true });
  await record(next, admin, "approval_proposed");
  await auditLog(admin, `Proposed approval of the ${kindOf(app)} ${displayName(app)}; waiting for a second admin`);
  try {
    await require("../adminNotificationService").notifyAdmins({
      title: app.type === "ambulance" ? "Ambulance service approval needs a second admin" : "Blood bank approval needs a second admin",
      message: `${nameOf(admin)} proposed approving ${displayName(app)}. Another admin must confirm it.`,
      link: `/organization-applications/${app._id}`,
      category: "verification",
      permission: "approve_verification",
    });
  } catch (_) { /* best effort */ }
  return getForAdmin(id, { now });
}

/** The second admin confirms a proposed approval. They can't be the one who proposed it. */
async function confirmApproval(admin, id, body = {}, { now = Date.now() } = {}) {
  const app = await load(id);
  requireRevision(app, body.revision);
  if (app.status !== "in_review" || !app.review.approval || !app.review.approval.requestedBy) {
    throw new ApplicationError(409, "NO_APPROVAL_PENDING", "No approval is waiting for confirmation.");
  }
  if (String(app.review.approval.requestedBy) === String(admin._id)) {
    throw new ApplicationError(403, "SAME_ADMIN", "A different admin must confirm the approval.");
  }
  await requireNoConflict(app, admin);
  const blockers = approvalBlockers(app, { now });
  if (blockers.length) throw new ApplicationError(400, "NOT_READY", "This application can't be approved yet.", { blockers });
  return finalizeApproval(app, admin, now, { proposedBy: app.review.approval.requestedByName });
}

/** The proposer (or a platform admin) withdraws a proposed approval. */
async function cancelApproval(admin, id, body = {}, { now = Date.now() } = {}) {
  const app = await load(id);
  requireRevision(app, body.revision);
  if (!app.review.approval || !app.review.approval.requestedBy) throw new ApplicationError(409, "NO_APPROVAL_PENDING", "No approval is waiting.");
  if (String(app.review.approval.requestedBy) !== String(admin._id) && admin.role !== "platform_admin") {
    throw new ApplicationError(403, "NOT_ASSIGNED", "Only the admin who proposed it can withdraw this approval.");
  }
  const next = await commit(app, { status: "in_review" }, { $set: NO_APPROVAL }, { keepApproval: true });
  await record(next, admin, "approval_withdrawn");
  return getForAdmin(id, { now });
}

async function finalizeApproval(app, admin, now, { proposedBy = "" } = {}) {
  const id = String(app._id);
  const next = await commit(app, { status: "in_review" }, {
    $set: {
      status: "approved",
      "review.decidedAt": new Date(now),
      "review.decidedBy": admin._id,
      "review.decidedByName": proposedBy ? `${proposedBy} and ${nameOf(admin)}` : nameOf(admin),
    },
  }, { keepApproval: true });
  await Organization.updateOne(
    { _id: app.organizationId },
    { $set: { status: "verified", verifiedAt: new Date(now), verifiedBy: admin._id, suspension: { reason: "", code: "", at: null, by: null } } },
  );
  await Branch.updateMany({ organizationId: app.organizationId, status: "under_review" }, { $set: { status: "active" } });
  await Membership.updateMany({ organizationId: app.organizationId, role: "owner", status: "pending" }, { $set: { status: "active" } });
  await syncListing(next, now);
  await record(next, admin, "approved", proposedBy ? { proposedBy } : {});
  await auditLog(admin, `Approved the ${kindOf(app)} ${displayName(app)} (licence ${app.licence.number})${proposedBy ? `, proposed by ${proposedBy}` : ""}`);
  await tellApplicant(next, `Your ${kindOf(app)} is verified`, `${displayName(app)} has been approved and is now a verified ${kindOf(app)} on the platform.`);
  return getForAdmin(id, { now });
}

async function reject(admin, id, body = {}, { now = Date.now() } = {}) {
  const app = await load(id);
  requireRevision(app, body.revision);
  requireMine(app, admin);
  const reasons = [...new Set(Array.isArray(body.reasons) ? body.reasons : [])];
  const note = str(body.note, 1000);
  const fields = {};
  if (!reasons.length || reasons.some((k) => !rc.REJECTION_REASONS[k])) fields.reasons = "Choose at least one reason from the list.";
  if (note.length < 10) fields.note = "Write a note for the applicant (at least 10 characters).";
  if (Object.keys(fields).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", fields);
  const next = await commit(app, { status: "in_review" }, {
    $set: {
      status: "rejected",
      "review.rejection": { reasons, note },
      "review.decidedAt": new Date(now),
      "review.decidedBy": admin._id,
      "review.decidedByName": nameOf(admin),
    },
  });
  // The licence and registration number are freed, so a corrected new application isn't a "duplicate".
  await Organization.updateOne({ _id: app.organizationId }, { $set: { status: "rejected", dedupeActive: false } });
  await Branch.updateMany({ organizationId: app.organizationId }, { $set: { status: "rejected", dedupeActive: false } });
  await Membership.updateMany(
    { organizationId: app.organizationId, status: { $ne: "revoked" } },
    { $set: { status: "revoked", revokedAt: new Date(now), revokedReason: "application_rejected" } },
  );
  await record(next, admin, "rejected", { reasons });
  await auditLog(admin, `Rejected the application for ${displayName(app)} (${reasons.join(", ")})`);
  await tellApplicant(next, "Your application wasn't approved", `We couldn't approve ${displayName(app)}. Open the app to see why and what you can do next.`);
  return getForAdmin(id, { now });
}

async function loadApprovedOrg(app) {
  if (app.status !== "approved" || !app.organizationId) {
    throw new ApplicationError(409, "NOT_APPROVED", "Only an approved organization can be suspended or reinstated.");
  }
  return Organization.findById(app.organizationId).lean();
}

async function suspend(admin, id, body = {}, { now = Date.now() } = {}) {
  const app = await load(id);
  const org = await loadApprovedOrg(app);
  const reason = str(body.reason, 500);
  if (reason.length < 10) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { reason: "Give a reason (at least 10 characters). The owner sees it." });
  const done = await Organization.findOneAndUpdate(
    { _id: org._id, status: "verified" },
    { $set: { status: "suspended", suspension: { reason, code: "admin", at: new Date(now), by: admin._id } } },
    { new: true },
  );
  if (!done) throw new ApplicationError(409, "NOT_VERIFIED", "Only a verified organization can be suspended.");
  await syncListing(app, now);
  // Requests nobody answered yet go back to the requester; trips under way are finished.
  if (org.type === "ambulance") await require("./trips").closeWaiting(org._id, "service_suspended", { now });
  await record(app, admin, "suspended", { reason });
  await auditLog(admin, `Suspended the ${kindOf(app)} ${displayName(app)}: ${reason}`);
  await tellApplicant(app, `Your ${kindOf(app)} is suspended`, `${displayName(app)} has been suspended and is hidden from the platform. Open the app to see why.`);
  return getForAdmin(id, { now });
}

async function reinstate(admin, id, body = {}, { now = Date.now() } = {}) {
  const app = await load(id);
  const org = await loadApprovedOrg(app);
  const branch = await Branch.findOne({ organizationId: org._id, isMain: true }).select("licence").lean();
  const expiry = branch && branch.licence ? branch.licence.expiryDate : app.licence.expiryDate;
  if (!expiry || expiry <= v.pktToday(now)) {
    throw new ApplicationError(400, "LICENCE_EXPIRED", `The licence has expired. It must be renewed before the ${kindOf(app)} can be reinstated.`);
  }
  // Separation of duties: whoever suspended a blood bank doesn't lift their own suspension.
  if (org.suspension && org.suspension.code === "admin" && org.suspension.by && String(org.suspension.by) === String(admin._id)) {
    throw new ApplicationError(403, "SAME_ADMIN", `A different admin must reinstate a ${kindOf(app)} you suspended.`);
  }
  // A blood bank without an active owner comes back only through an ownership transfer.
  const owner = await Membership.findOne({ organizationId: org._id, role: "owner", status: "active" }).select("_id").lean();
  if (!owner) {
    throw new ApplicationError(409, "NO_OWNER", `This ${kindOf(app)} has no active owner. Confirm a new owner with an ownership transfer first.`);
  }
  const note = str(body.note, 500);
  const done = await Organization.findOneAndUpdate(
    { _id: org._id, status: "suspended" },
    { $set: { status: "verified", suspension: { reason: "", code: "", at: null, by: null } } },
    { new: true },
  );
  if (!done) throw new ApplicationError(409, "NOT_SUSPENDED", "This organization isn't suspended.");
  await syncListing(app, now);
  await record(app, admin, "reinstated", { note });
  await auditLog(admin, `Reinstated the ${kindOf(app)} ${displayName(app)}`);
  await tellApplicant(app, `Your ${kindOf(app)} is active again`, `${displayName(app)} has been reinstated and is verified again.`);
  return getForAdmin(id, { now });
}

// ---- licence expiry (daily job) ---------------------------------------------------------

/**
 * Verified organizations whose main-branch licence has expired are suspended; owners are
 * warned once when expiry is within LICENCE_WARNING_DAYS. Safe to run any number of times.
 */
async function runLicenceExpiry({ now = Date.now() } = {}) {
  const today = v.pktToday(now);
  const warnBy = v.pktToday(now + rc.LICENCE_WARNING_DAYS * 24 * 3600 * 1000);
  const orgs = await Organization.find({ status: "verified" }).select("_id applicationId").lean();
  let suspended = 0;
  let warned = 0;
  for (const org of orgs) {
    const branch = await Branch.findOne({ organizationId: org._id, isMain: true }).select("licence expiryWarnedFor").lean();
    if (!branch || !branch.licence) continue;
    const expiry = branch.licence.expiryDate;
    const app = org.applicationId ? await Application.findById(org.applicationId).lean() : null;
    if (!app) continue;
    if (!expiry || expiry <= today) {
      const done = await Organization.findOneAndUpdate(
        { _id: org._id, status: "verified" },
        { $set: { status: "suspended", suspension: { reason: "The licence has expired. Renew it and contact us to be reinstated.", code: "licence_expired", at: new Date(now) } } },
      );
      if (done) {
        suspended += 1;
        await syncListing(app, now);
        if (org.type === "ambulance") await require("./trips").closeWaiting(org._id, "service_suspended", { now });
        await record(app, null, "suspended", { reason: "licence_expired" }, "system");
        await tellApplicant(app, `Your ${kindOf(app)} is suspended`, `The licence for ${displayName(app)} has expired, so it is hidden from the platform until it is renewed.`);
      }
    } else if (expiry <= warnBy && branch.expiryWarnedFor !== expiry) {
      await Branch.updateOne({ _id: branch._id }, { $set: { expiryWarnedFor: expiry } });
      warned += 1;
      await record(app, null, "licence_expiry_warning", { expiryDate: expiry }, "system");
      await tellApplicant(app, "Your licence expires soon", `The licence for ${displayName(app)} expires on ${expiry}. Renew it to stay verified.`);
    }
  }
  // Repairs any listing a failed sync left behind (verified and suspended organizations).
  const live = await Organization.find({ status: { $in: ["verified", "suspended"] } }).select("applicationId").lean();
  for (const org of live) {
    const app = org.applicationId ? await Application.findById(org.applicationId).lean() : null;
    if (app && app.status === "approved") await syncListing(app, now);
  }
  return { suspended, warned };
}

module.exports = {
  TABS,
  approvalBlockers,
  requiredChecks,
  listQueue,
  queueCounts,
  getForAdmin,
  documentLinkForAdmin,
  claim,
  release,
  setCheck,
  scheduleVideo,
  recordVideo,
  requestCorrections,
  approve,
  confirmApproval,
  cancelApproval,
  reject,
  suspend,
  reinstate,
  runLicenceExpiry,
  setNotifier,
  setAuditWriter,
};
