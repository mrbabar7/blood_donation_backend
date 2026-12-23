// Admin handling of Needs Attention cases, appeals, evidence and non-cooperation
// restrictions for the new Request Lifecycle (FD 12, 13). The rules live in
// services/requestLifecycle/cases.js; this layer reads the signed-in Admin, lists
// cases and writes the audit log. Every evidence opening is logged by the service.
const mongoose = require("mongoose");
const AdminCase = require("../../models/adminCaseModel");
const UserRestriction = require("../../models/userRestrictionModel");
const Admin = require("../../models/adminModel");
const { DonationRequest, Donor } = require("../../models/formModel");
const { PERMISSIONS, roleHasPermission } = require("../../config/adminPermissions");
const { adminRow, nameOf } = require("../../services/requestLifecycle/adminView");
const { BASIS } = require("../../services/requestLifecycle/cases");
const lifecycle = require("../requestLifecycleController");
const { writeAuditLog } = require("./auditLogController");

const validId = (id) => mongoose.Types.ObjectId.isValid(String(id || ""));
const adminOf = (req) => ({
  id: String(req.admin._id),
  name: req.admin.name,
  supervisor: roleHasPermission(req.admin.role, PERMISSIONS.SUPERVISE_CASES),
});
const svc = () => lifecycle.lifecycleService();
const ipOf = (req) => String(req.ip || "");

const MESSAGES = {
  NOT_FOUND: "Case not found.",
  CASE_CLOSED: "This case is already closed.",
  CASE_CHANGED: "This case changed. Reload and try again.",
  NOT_ASSIGNED: "Only the assigned Admin or a supervisor can do this.",
  ASSIGNED_TO_OTHER: "This case is assigned to another Admin.",
  SUPERVISOR_ONLY: "Only a case supervisor can do this.",
  EVIDENCE_ACCESS_DENIED: "Only the assigned Admin, the appeal Admin or a supervisor can open evidence.",
  NOT_NEEDS_ATTENTION: "The request is no longer in Needs Attention.",
  BASIS_NOT_ALLOWED: "This basis is not allowed for this outcome.",
  PARTIES_DO_NOT_CONFIRM: "Both parties have not confirmed this outcome.",
  STRONG_EVIDENCE_REQUIRED: "Donation Not Completed needs both parties confirming or strong evidence (a facility record).",
  EVIDENCE_REQUIRED: "Completed (Admin-verified) needs both parties confirming or reliable evidence. One party's word is not enough.",
  RESTRICTION_NOT_ALLOWED: "A restriction is only possible with Closed – Unverified.",
  PARTY_NOT_SILENT: "Only a party recorded as silent (every contact unanswered, no statement) can be restricted.",
  DIFFERENT_ADMIN_REQUIRED: "An appeal must be decided by a different Admin.",
  APPEAL_DECIDED: "This appeal was already decided.",
  NO_PENDING_APPEAL: "There is no pending appeal.",
  ALREADY_LIFTED: "This restriction was already lifted.",
  NO_PRESUMED_REST: "There is no presumed rest to lift.",
  BAD_DONATION_DATE: "The verified donation date is not valid.",
  REQUEST_CHANGED: "The request changed. Reload and try again.",
};

function send(res, r) {
  if (r.ok) {
    const { ok, status, ...rest } = r;
    return res.status(status || 200).json({ success: true, ...rest });
  }
  const { ok, status, code, ...rest } = r;
  return res.status(status || 400).json({ success: false, code, message: MESSAGES[code] || code, ...rest });
}
const handle = (fn) => async (req, res) => {
  try {
    if (Object.values(req.params || {}).some((v) => !validId(v))) return send(res, { ok: false, status: 404, code: "NOT_FOUND" });
    return send(res, await fn(req));
  } catch (e) {
    if (e && e.status && e.code) return send(res, { ok: false, status: e.status, code: e.code, message: e.message });
    console.error("[admin cases]", e && e.message);
    return res.status(500).json({ success: false, message: "Something went wrong." });
  }
};
const audit = (req, action) => writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action, category: "requests" });

const iso = (d) => (d ? new Date(d).toISOString() : null);
async function namesOf(ids) {
  const list = await Admin.find({ _id: { $in: [...new Set(ids.filter(Boolean).map(String))] } }).select("name").lean();
  return new Map(list.map((a) => [String(a._id), a.name]));
}

function caseRow(c, card, donor, admins) {
  const pending = (c.appeals || []).filter((a) => a.status === "pending").length;
  return {
    id: String(c._id),
    cardId: String(c.cardId),
    reason: c.reason,
    status: c.status,
    openedAt: iso(c.openedAt),
    lastActivityAt: iso(c.lastActivityAt),
    assignedAdmin: c.assignedAdminId ? { id: String(c.assignedAdminId), name: admins.get(String(c.assignedAdminId)) || "" } : null,
    outcome: c.outcome && c.outcome.status ? { status: c.outcome.status, name: nameOf(c.outcome.status), at: iso(c.outcome.decidedAt) } : null,
    pendingAppeals: pending,
    legalHold: !!c.legalHold,
    request: card ? adminRow(card, donor) : null,
  };
}

// GET /admin/v2/cases?view=open|mine|unassigned|appeals|closed&page&limit
exports.listCases = handle(async (req) => {
  const admin = adminOf(req);
  const view = ["open", "mine", "unassigned", "appeals", "closed"].includes(req.query.view) ? req.query.view : "open";
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 20), 100);
  const filter = {};
  if (view === "open") filter.status = "open";
  if (view === "mine") Object.assign(filter, { status: "open", assignedAdminId: admin.id });
  if (view === "unassigned") Object.assign(filter, { status: "open", assignedAdminId: null });
  if (view === "appeals") filter["appeals.status"] = "pending";
  if (view === "closed") filter.status = "closed";
  const sort = view === "closed" ? { closedAt: -1 } : { openedAt: 1 };
  const [list, total, counts] = await Promise.all([
    AdminCase.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean(),
    AdminCase.countDocuments(filter),
    Promise.all([
      AdminCase.countDocuments({ status: "open" }),
      AdminCase.countDocuments({ status: "open", assignedAdminId: admin.id }),
      AdminCase.countDocuments({ status: "open", assignedAdminId: null }),
      AdminCase.countDocuments({ "appeals.status": "pending" }),
    ]),
  ]);
  const cards = await DonationRequest.find({ _id: { $in: list.map((c) => c.cardId) }, engine: "v2" }).lean();
  const cardById = new Map(cards.map((c) => [String(c._id), c]));
  const donors = await Donor.find({ _id: { $in: cards.map((c) => c.donorId) } }).select("fullName").lean();
  const donorById = new Map(donors.map((d) => [String(d._id), d]));
  const admins = await namesOf(list.map((c) => c.assignedAdminId));
  return {
    ok: true,
    view,
    counts: { open: counts[0], mine: counts[1], unassigned: counts[2], appeals: counts[3] },
    cases: list.map((c) => {
      const card = cardById.get(String(c.cardId));
      return caseRow(c, card, card && donorById.get(String(card.donorId)), admins);
    }),
    pagination: { currentPage: page, totalPages: Math.ceil(total / limit) || 1, total },
  };
});

// GET /admin/v2/cases/:id
exports.getCase = handle(async (req) => {
  const admin = adminOf(req);
  const r = await svc().caseDetail(admin, req.params.id);
  if (!r.ok) return r;
  const c = r.case;
  const donor = await Donor.findById(r.card.donorId).select("fullName presumedRestCardId nextAvailableDate requestRestrictedUntil").lean();
  const ids = [c.assignedAdminId, c.outcome && c.outcome.decidedBy, ...(c.contacts || []).map((x) => x.adminId), ...(c.appeals || []).map((a) => a.decidedBy), ...r.evidenceAccess.map((a) => a.adminId), ...r.restrictions.map((x) => x.createdBy)];
  const admins = await namesOf(ids);
  const nameFor = (id) => (id ? { id: String(id), name: admins.get(String(id)) || "" } : null);
  return {
    ok: true,
    case: {
      ...caseRow(c, r.card, donor, admins),
      outcome: c.outcome && c.outcome.status ? { ...c.outcome, name: nameOf(c.outcome.status), decidedBy: nameFor(c.outcome.decidedBy) } : null,
      contacts: (c.contacts || []).map((x) => ({ ...x, id: String(x._id), admin: nameFor(x.adminId) })),
      appeals: (c.appeals || []).map((a) => ({ id: String(a._id), role: a.role, at: iso(a.at), reason: a.reason, status: a.status, decidedBy: nameFor(a.decidedBy), decidedAt: iso(a.decidedAt), newOutcome: a.newOutcome, note: a.note })),
      closedAt: iso(c.closedAt),
      retainUntil: iso(c.retainUntil),
    },
    positions: r.positions,
    failure: r.failure,
    statements: r.statements,
    silent: r.silent,
    appealDeadline: r.appealDeadline,
    capacity: r.capacity,
    canDecide: r.canDecide,
    me: { id: admin.id, supervisor: admin.supervisor },
    evidence: r.evidence,
    evidenceAccess: r.evidenceAccess.map((a) => ({ evidenceId: String(a.evidenceId), admin: nameFor(a.adminId), capacity: a.capacity, action: a.action, at: iso(a.at) })),
    restrictions: r.restrictions.map((x) => ({ id: String(x._id), role: x.role, from: iso(x.from), until: iso(x.until), liftedAt: iso(x.liftedAt), createdBy: nameFor(x.createdBy), appeal: x.appeal && x.appeal.status ? x.appeal : null })),
    presumedRest: donor && donor.presumedRestCardId && String(donor.presumedRestCardId) === String(r.card._id) ? { until: iso(donor.nextAvailableDate) } : null,
    outcomes: Object.entries(BASIS).map(([status, bases]) => ({ status, name: nameOf(status), bases })),
  };
});

const act = (fn, auditText) =>
  handle(async (req) => {
    const r = await fn(adminOf(req), req);
    if (r.ok && auditText) await audit(req, auditText(req));
    return r;
  });

exports.assignCase = act((a, req) => svc().assign(a, req.params.id, { adminId: req.body && req.body.adminId }), (req) => `Assigned lifecycle case ${req.params.id}`);
exports.logContact = act((a, req) => svc().logContact(a, req.params.id, req.body || {}), (req) => `Logged contact on lifecycle case ${req.params.id}`);
exports.addEvidence = act(
  (a, req) => svc().addAdminEvidence(a, req.params.id, { file: req.file, note: req.body && req.body.note, tier: (req.body && req.body.tier) || null }),
  (req) => `Added evidence to lifecycle case ${req.params.id}`,
);
exports.setEvidenceTier = act((a, req) => svc().setEvidenceTier(a, req.params.id, req.params.evidenceId, req.body || {}, ipOf(req)), null);
exports.openEvidence = act((a, req) => svc().openEvidence(a, req.params.id, req.params.evidenceId, ipOf(req)), null);
exports.decideCase = act((a, req) => svc().decide(a, req.params.id, req.body || {}), (req) => `Recorded outcome ${req.body && req.body.outcome} on lifecycle case ${req.params.id}`);
exports.decideAppeal = act(
  (a, req) => svc().decideAppeal(a, req.params.id, req.params.appealId, req.body || {}),
  (req) => `Decided appeal (${req.body && req.body.decision}) on lifecycle case ${req.params.id}`,
);
exports.liftPresumedRest = act((a, req) => svc().liftPresumedRest(a, req.params.id), (req) => `Lifted presumed rest on lifecycle case ${req.params.id}`);
exports.setLegalHold = act((a, req) => svc().setLegalHold(a, req.params.id, { on: !!(req.body && req.body.on) }), (req) => `${req.body && req.body.on ? "Set" : "Cleared"} legal hold on lifecycle case ${req.params.id}`);

// GET /admin/v2/restrictions?view=active|appeals|all
exports.listRestrictions = handle(async (req) => {
  const now = new Date();
  const view = ["active", "appeals", "all"].includes(req.query.view) ? req.query.view : "active";
  const filter = view === "active" ? { liftedAt: null, until: { $gt: now } } : view === "appeals" ? { "appeal.status": "pending" } : {};
  const list = await UserRestriction.find(filter).sort({ createdAt: -1 }).limit(200).lean();
  const admins = await namesOf(list.flatMap((x) => [x.createdBy, x.liftedBy]));
  return {
    ok: true,
    view,
    restrictions: list.map((x) => ({
      id: String(x._id),
      userId: String(x.userId),
      role: x.role,
      caseId: String(x.caseId),
      from: iso(x.from),
      until: iso(x.until),
      active: !x.liftedAt && new Date(x.until) > now,
      createdBy: { id: String(x.createdBy), name: admins.get(String(x.createdBy)) || "" },
      liftedAt: iso(x.liftedAt),
      liftedBy: x.liftedBy ? { id: String(x.liftedBy), name: admins.get(String(x.liftedBy)) || "" } : null,
      liftReason: x.liftReason || "",
      appeal: x.appeal && x.appeal.status ? { status: x.appeal.status, at: iso(x.appeal.at), reason: x.appeal.reason } : null,
    })),
  };
});
exports.liftRestriction = act((a, req) => svc().liftRestriction(a, req.params.id, req.body || {}), (req) => `Lifted restriction ${req.params.id}`);
exports.decideRestrictionAppeal = act(
  (a, req) => svc().decideRestrictionAppeal(a, req.params.id, req.body || {}),
  (req) => `Decided restriction appeal (${req.body && req.body.decision}) ${req.params.id}`,
);
