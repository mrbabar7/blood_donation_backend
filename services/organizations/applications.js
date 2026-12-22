// Organization registration applications (feature F1: Blood Bank registration).
//
// Who may act: only the applicant, on their own applications. Every rule is enforced
// here, on the server; the app hiding a button is never the protection.
// Drafts are saved section by section and can be resumed. Only a complete, valid,
// declared application can be submitted, and only submitted applications reach the
// Admin review queue (F2). Submission creates the Organization, its main Branch and
// a pending Owner membership; duplicates are refused by licence and by registration.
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

class ApplicationError extends Error {
  constructor(status, code, message, fields) {
    super(message);
    this.status = status;
    this.code = code;
    if (fields) this.fields = fields;
  }
}

const SECTIONS = {
  organization: { validate: (data) => v.validateOrganization(data) },
  branch: { validate: (data) => v.validateBranch(data) },
  representative: { validate: (data) => v.validateRepresentative(data) },
  licence: { validate: (data, app, now) => v.validateLicence(data, { province: app.branch && app.branch.province, type: app.type, now }) },
};

// Within this distance of another organization's active branch, the reviewer is told.
const NEARBY_BRANCH_METRES = 25;

const isId = (x) => mongoose.isValidObjectId(x);

function addressKey(fullAddress, city) {
  const clean = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/g, " ").trim();
  return `${clean(fullAddress)}|${clean(city)}`;
}

function metresBetween(a, b) {
  const R = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function logEvent(app, actorId, type, data = {}) {
  try {
    await OrgEvent.create({
      applicationId: app._id,
      organizationId: app.organizationId || null,
      actorType: "user",
      actorId,
      type,
      data,
    });
  } catch (err) {
    // History must never block the applicant's action; the failure is visible in logs.
    console.error("organization event log failed:", err.message);
  }
}

async function currentDocuments(applicationId) {
  return OrgDocument.find({ applicationId, status: "current" }).sort({ createdAt: 1 }).lean();
}

/** The applicant's view of an application. Review flags are never included. */
function toView(app, documents, { now = Date.now() } = {}) {
  const authority = app.branch && app.branch.province ? config.licensingAuthorityFor(app.branch.province, app.type) : null;
  const missing = app.status === "draft" ? v.missingItems(app, documents, { now }) : [];
  return {
    id: String(app._id),
    type: app.type,
    status: app.status,
    revision: app.revision,
    organization: { ...app.organization },
    branch: { ...app.branch, location: app.branch && app.branch.location ? { ...app.branch.location } : null },
    representative: {
      ...app.representative,
      cnic: v.formatCnic(app.representative && app.representative.cnic),
    },
    licence: { ...app.licence, authority },
    documents: documents.map((d) => ({
      id: String(d._id),
      kind: d.kind,
      mimeType: d.mimeType,
      bytes: d.bytes,
      originalName: d.originalName,
      uploadedAt: d.createdAt,
    })),
    missing,
    canEdit: app.status === "draft",
    canSubmit: app.status === "draft" && missing.length === 0,
    canWithdraw: app.status === "submitted",
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
    submittedAt: app.submittedAt,
    withdrawnAt: app.withdrawnAt,
  };
}

async function loadOwn(userId, id) {
  if (!isId(id)) throw new ApplicationError(404, "NOT_FOUND", "Application not found.");
  const app = await Application.findOne({ _id: id, applicantId: userId }).lean();
  if (!app) throw new ApplicationError(404, "NOT_FOUND", "Application not found.");
  return app;
}

function requireDraft(app) {
  if (app.status !== "draft") {
    throw new ApplicationError(409, "NOT_EDITABLE", "This application has been submitted and can't be changed.");
  }
}

// ---- operations -----------------------------------------------------------------

async function createApplication(user, { type } = {}, { now = Date.now() } = {}) {
  if (!user.isVerified) {
    throw new ApplicationError(403, "ACCOUNT_NOT_VERIFIED", "Verify your phone number or email before registering an organization.");
  }
  if (!config.ORGANIZATION_TYPES.includes(type)) throw new ApplicationError(400, "BAD_TYPE", "Choose an organization type.");
  if (!config.OPEN_TYPES.includes(type)) {
    throw new ApplicationError(400, "TYPE_NOT_OPEN", "Registration for this type of organization isn't open yet.");
  }
  const open = await Application.countDocuments({ applicantId: user._id, status: { $in: ["draft", "submitted"] } });
  if (open >= config.MAX_OPEN_APPLICATIONS) {
    throw new ApplicationError(409, "TOO_MANY_OPEN", `You can have up to ${config.MAX_OPEN_APPLICATIONS} open applications. Finish or discard one first.`);
  }
  const app = await Application.create({ applicantId: user._id, type });
  await logEvent(app, user._id, "created", { type });
  return toView(app.toObject(), [], { now });
}

async function listMine(userId, { now = Date.now() } = {}) {
  const apps = await Application.find({ applicantId: userId }).sort({ updatedAt: -1 }).limit(20).lean();
  const docs = await OrgDocument.find({ applicationId: { $in: apps.map((a) => a._id) }, status: "current" }).lean();
  return apps.map((a) => toView(a, docs.filter((d) => String(d.applicationId) === String(a._id)), { now }));
}

async function getMine(userId, id, { now = Date.now() } = {}) {
  const app = await loadOwn(userId, id);
  return toView(app, await currentDocuments(app._id), { now });
}

/**
 * Saves one section of a draft. Fields that are sent and filled must be valid; empty
 * fields are allowed (a draft may be incomplete). `revision`, when sent, must match
 * the stored one so an older screen can't overwrite a newer save.
 */
async function saveSection(userId, id, section, data, { revision, now = Date.now() } = {}) {
  const def = SECTIONS[section];
  if (!def) throw new ApplicationError(400, "BAD_SECTION", "Unknown section.");
  const app = await loadOwn(userId, id);
  requireDraft(app);
  if (revision !== undefined && revision !== null && Number(revision) !== app.revision) {
    throw new ApplicationError(409, "STALE", "This application was changed elsewhere. Reload it and try again.");
  }
  const r = def.validate(data || {}, app, now);
  if (!r.ok) throw new ApplicationError(400, "INVALID", "Some details need fixing.", r.errors);

  const $set = {};
  for (const [k, val] of Object.entries(r.value)) $set[`${section}.${k}`] = val;
  const updated = await Application.findOneAndUpdate(
    { _id: app._id, applicantId: userId, status: "draft", revision: app.revision },
    { $set, $inc: { revision: 1 } },
    { new: true, lean: true },
  );
  if (!updated) throw new ApplicationError(409, "STALE", "This application was changed elsewhere. Reload it and try again.");
  await logEvent(updated, userId, "section_saved", { section, fields: Object.keys(r.value) });
  return toView(updated, await currentDocuments(updated._id), { now });
}

async function uploadDocument(userId, id, kind, file, { now = Date.now() } = {}) {
  if (!config.DOCUMENT_KINDS[kind]) throw new ApplicationError(400, "BAD_KIND", "Unknown document type.");
  const app = await loadOwn(userId, id);
  requireDraft(app);
  const checked = storage.checkDocumentFile(file);
  const store = storage.getDocumentStorage();
  const saved = await store.save(file, checked);

  const previous = await OrgDocument.findOneAndUpdate(
    { applicationId: app._id, kind, status: "current" },
    { $set: { status: "replaced", endedAt: new Date(now) } },
    { new: false },
  );
  let doc;
  try {
    doc = await OrgDocument.create({
      applicationId: app._id,
      uploadedBy: userId,
      kind,
      mimeType: checked.mimeType,
      bytes: file.buffer.length,
      sha256: storage.sha256(file.buffer),
      originalName: String(file.originalname || "").slice(0, 200),
      storage: saved,
    });
  } catch (err) {
    await store.remove(saved).catch(() => {});
    // Put the earlier document back so a failed replacement never loses it.
    if (previous) {
      await OrgDocument.updateOne(
        { _id: previous._id, status: "replaced" },
        { $set: { status: "current", endedAt: null } },
      ).catch(() => {});
    }
    if (err && err.code === 11000) {
      throw new ApplicationError(409, "UPLOAD_CONFLICT", "Another upload of this document finished first. Reload and try again.");
    }
    throw err;
  }
  // A replaced draft document is not needed by anyone: delete the file, keep the row.
  if (previous) await store.remove(previous.storage).catch((e) => console.error("document cleanup failed:", e.message));
  await Application.updateOne({ _id: app._id }, { $inc: { revision: 1 } });
  await logEvent(app, userId, previous ? "document_replaced" : "document_uploaded", { kind, documentId: doc._id });
  return getMine(userId, id, { now });
}

async function removeDocument(userId, id, documentId, { now = Date.now() } = {}) {
  const app = await loadOwn(userId, id);
  requireDraft(app);
  if (!isId(documentId)) throw new ApplicationError(404, "NOT_FOUND", "Document not found.");
  const doc = await OrgDocument.findOneAndUpdate(
    { _id: documentId, applicationId: app._id, status: "current" },
    { $set: { status: "removed", endedAt: new Date(now) } },
    { new: true },
  );
  if (!doc) throw new ApplicationError(404, "NOT_FOUND", "Document not found.");
  await storage.getDocumentStorage().remove(doc.storage).catch((e) => console.error("document cleanup failed:", e.message));
  await Application.updateOne({ _id: app._id }, { $inc: { revision: 1 } });
  await logEvent(app, userId, "document_removed", { kind: doc.kind, documentId: doc._id });
  return getMine(userId, id, { now });
}

/** A short-lived private link to one of the applicant's own current documents. */
async function documentLink(userId, id, documentId) {
  const app = await loadOwn(userId, id);
  if (!isId(documentId)) throw new ApplicationError(404, "NOT_FOUND", "Document not found.");
  const doc = await OrgDocument.findOne({ _id: documentId, applicationId: app._id, status: "current" }).lean();
  if (!doc) throw new ApplicationError(404, "NOT_FOUND", "Document not found.");
  const url = await storage.getDocumentStorage().signedUrl(doc.storage, storage.LINK_TTL_SECONDS);
  await logEvent(app, userId, "document_viewed", { kind: doc.kind, documentId: doc._id });
  return { url, expiresInSeconds: storage.LINK_TTL_SECONDS, mimeType: doc.mimeType };
}

/** Re-checks every section as a whole, as if all fields were sent again. */
function revalidateAll(app, now) {
  const errors = {};
  for (const [section, def] of Object.entries(SECTIONS)) {
    const r = def.validate(app[section] || {}, app, now);
    if (!r.ok) errors[section] = r.errors;
  }
  return errors;
}

async function reviewFlagsFor(branchData, addrKey) {
  const flags = [];
  const sameAddress = await Branch.find({ dedupeActive: true, "address.key": addrKey }).select("_id").limit(5).lean();
  for (const b of sameAddress) flags.push({ code: "SAME_ADDRESS", detail: "Another organization's branch has the same address.", relatedBranchId: b._id });
  const loc = branchData.location;
  if (loc) {
    const d = 0.0005; // ~55 m box, then exact distance
    const near = await Branch.find({
      dedupeActive: true,
      "location.latitude": { $gte: loc.latitude - d, $lte: loc.latitude + d },
      "location.longitude": { $gte: loc.longitude - d, $lte: loc.longitude + d },
    }).select("_id location").limit(20).lean();
    for (const b of near) {
      if (sameAddress.some((s) => String(s._id) === String(b._id))) continue;
      if (metresBetween(loc, b.location) <= NEARBY_BRANCH_METRES) {
        flags.push({ code: "NEARBY_BRANCH", detail: `Another organization's branch is within ${NEARBY_BRANCH_METRES} m.`, relatedBranchId: b._id });
      }
    }
  }
  return flags;
}

async function submit(userId, id, { declarationAccepted, revision, now = Date.now() } = {}) {
  const app = await loadOwn(userId, id);
  requireDraft(app);
  if (revision !== undefined && revision !== null && Number(revision) !== app.revision) {
    throw new ApplicationError(409, "STALE", "This application was changed elsewhere. Reload it and try again.");
  }
  if (declarationAccepted !== true) {
    throw new ApplicationError(400, "DECLARATION_REQUIRED", "Confirm the declaration before submitting.");
  }
  const docs = await currentDocuments(app._id);
  const missing = v.missingItems(app, docs, { now });
  if (missing.length) throw new ApplicationError(400, "INCOMPLETE", "Some required details or documents are missing.", { missing });
  const errors = revalidateAll(app, now);
  if (Object.keys(errors).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", errors);

  const province = app.branch.province;
  if (!config.isProvinceEnabled(province)) {
    throw new ApplicationError(400, "PROVINCE_NOT_OPEN", `Registration isn't available in ${province} yet.`);
  }
  const authority = config.licensingAuthorityFor(province, app.type);
  if (!authority) throw new ApplicationError(400, "NO_AUTHORITY", "Registration for this organization type isn't available in your province yet.");

  const form = v.legalFormOf(app.organization.legalForm);
  const registrationKey = form.registrationRequired && app.organization.registrationNumber
    ? `${form.key}:${v.normalizeKey(app.organization.registrationNumber)}`
    : "";
  const licenceKey = `${authority.code}:${v.normalizeKey(app.licence.number)}`;
  const addrKey = addressKey(app.branch.fullAddress, app.branch.city);

  // Friendly checks first; the unique indexes below are what make them race-safe.
  if (await Branch.exists({ dedupeActive: true, "licence.key": licenceKey })) {
    throw new ApplicationError(409, "DUPLICATE_LICENCE", "This licence number is already registered. If you believe this is wrong, contact support.");
  }
  if (registrationKey && (await Organization.exists({ dedupeActive: true, registrationKey }))) {
    throw new ApplicationError(409, "DUPLICATE_ORGANIZATION", "An organization with this registration number is already registered. If you believe this is wrong, contact support.");
  }
  const flags = await reviewFlagsFor(app.branch, addrKey);

  let org = null;
  let branch = null;
  let membership = null;
  const undo = async () => {
    if (membership) await Membership.deleteOne({ _id: membership._id }).catch(() => {});
    if (branch) await Branch.deleteOne({ _id: branch._id }).catch(() => {});
    if (org) await Organization.deleteOne({ _id: org._id }).catch(() => {});
  };
  try {
    org = await Organization.create({
      type: app.type,
      legalName: app.organization.legalName,
      tradingName: app.organization.tradingName || "",
      legalForm: form.key,
      registrationNumber: app.organization.registrationNumber || "",
      registrationAuthority: app.organization.registrationAuthority || "",
      registrationKey,
      province,
      createdBy: userId,
      applicationId: app._id,
    });
    branch = await Branch.create({
      organizationId: org._id,
      isMain: true,
      name: app.branch.name,
      phone: app.branch.phone,
      address: { province, city: app.branch.city, fullAddress: app.branch.fullAddress, key: addrKey },
      location: app.branch.location,
      open24h: !!app.branch.open24h,
      openMinutes: app.branch.open24h ? null : app.branch.openMinutes,
      closeMinutes: app.branch.open24h ? null : app.branch.closeMinutes,
      operatingDays: app.branch.operatingDays,
      licence: {
        number: app.licence.number,
        key: licenceKey,
        authorityCode: authority.code,
        authorityName: authority.name,
        issueDate: app.licence.issueDate,
        expiryDate: app.licence.expiryDate,
      },
    });
    membership = await Membership.create({ userId, organizationId: org._id, role: "owner", status: "pending" });
  } catch (err) {
    await undo();
    if (err && err.code === 11000) {
      const licence = /licence\.key/.test(String(err.message));
      throw new ApplicationError(
        409,
        licence ? "DUPLICATE_LICENCE" : "DUPLICATE_ORGANIZATION",
        licence
          ? "This licence number is already registered. If you believe this is wrong, contact support."
          : "An organization with this registration number is already registered. If you believe this is wrong, contact support.",
      );
    }
    throw err;
  }

  const submitted = await Application.findOneAndUpdate(
    { _id: app._id, applicantId: userId, status: "draft", revision: app.revision },
    {
      $set: {
        status: "submitted",
        submittedAt: new Date(now),
        declarationAccepted: true,
        organizationId: org._id,
        branchId: branch._id,
        reviewFlags: flags,
      },
      $inc: { revision: 1 },
    },
    { new: true, lean: true },
  );
  if (!submitted) {
    await undo();
    throw new ApplicationError(409, "STALE", "This application was changed elsewhere. Reload it and try again.");
  }
  await logEvent(submitted, userId, "submitted", { organizationId: org._id, branchId: branch._id, flags: flags.map((f) => f.code) });
  return toView(submitted, docs, { now });
}

async function withdraw(userId, id, { now = Date.now() } = {}) {
  const app = await loadOwn(userId, id);
  if (app.status !== "submitted") throw new ApplicationError(409, "NOT_WITHDRAWABLE", "Only a submitted application can be withdrawn.");
  const updated = await Application.findOneAndUpdate(
    { _id: app._id, applicantId: userId, status: "submitted" },
    { $set: { status: "withdrawn", withdrawnAt: new Date(now) }, $inc: { revision: 1 } },
    { new: true, lean: true },
  );
  if (!updated) throw new ApplicationError(409, "NOT_WITHDRAWABLE", "Only a submitted application can be withdrawn.");
  await endOrganization(updated, now, "withdrawn_by_applicant");
  await logEvent(updated, userId, "withdrawn");
  return toView(updated, await currentDocuments(updated._id), { now });
}

async function endOrganization(app, now, reason) {
  if (!app.organizationId) return;
  await Organization.updateOne({ _id: app.organizationId }, { $set: { status: "withdrawn", dedupeActive: false } });
  await Branch.updateMany({ organizationId: app.organizationId }, { $set: { status: "withdrawn", dedupeActive: false } });
  await Membership.updateMany(
    { organizationId: app.organizationId, status: { $ne: "revoked" } },
    { $set: { status: "revoked", revokedAt: new Date(now), revokedReason: reason } },
  );
}

/** Deletes a draft and its files. Submitted applications are withdrawn instead. */
async function discardDraft(userId, id) {
  const app = await loadOwn(userId, id);
  requireDraft(app);
  const gone = await Application.findOneAndDelete({ _id: app._id, applicantId: userId, status: "draft" });
  if (!gone) throw new ApplicationError(409, "NOT_EDITABLE", "This application has been submitted and can't be changed.");
  await removeAllFiles(app._id);
  await logEvent(app, userId, "draft_discarded");
  return { discarded: true };
}

async function removeAllFiles(applicationId) {
  const docs = await OrgDocument.find({ applicationId, status: "current" }).lean();
  const store = docs.length ? storage.getDocumentStorage() : null;
  for (const d of docs) await store.remove(d.storage).catch((e) => console.error("document cleanup failed:", e.message));
  await OrgDocument.updateMany({ applicationId, status: "current" }, { $set: { status: "removed", endedAt: new Date() } });
}

/**
 * Account deletion: drafts are deleted with their files; submitted applications are
 * withdrawn so nothing stays under review for a person who no longer exists.
 */
async function closeForAccount(userId, { now = Date.now() } = {}) {
  const apps = await Application.find({ applicantId: userId, status: { $in: ["draft", "submitted"] } }).lean();
  for (const app of apps) {
    if (app.status === "draft") {
      await Application.deleteOne({ _id: app._id, status: "draft" });
      await removeAllFiles(app._id);
      await logEvent(app, userId, "draft_discarded", { reason: "account_deleted" });
    } else {
      const updated = await Application.findOneAndUpdate(
        { _id: app._id, status: "submitted" },
        { $set: { status: "withdrawn", withdrawnAt: new Date(now) }, $inc: { revision: 1 } },
        { new: true, lean: true },
      );
      if (updated) {
        await endOrganization(updated, now, "account_deleted");
        await logEvent(updated, userId, "withdrawn", { reason: "account_deleted" });
      }
    }
  }
  return { closed: apps.length };
}

module.exports = {
  ApplicationError,
  SECTIONS,
  NEARBY_BRANCH_METRES,
  addressKey,
  metresBetween,
  toView,
  createApplication,
  listMine,
  getMine,
  saveSection,
  uploadDocument,
  removeDocument,
  documentLink,
  submit,
  withdraw,
  discardDraft,
  closeForAccount,
};
