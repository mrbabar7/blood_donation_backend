// Patient requests to verified hospitals (Hospitals).
//
// A donor or seeker asks one branch of a verified hospital for one service: an
// appointment on a preferred day, a bed of a given type, or an answer to a question.
// Coordinators and reception at that branch answer: accept with a time (appointment), a
// hold of some hours (bed) or an answer (question), or decline with a reason. Accepted
// visits end as completed or didn't come. Requests nobody answers expire (2 hours for a
// bed, 48 hours otherwise), a bed hold ends after its hours, and an accepted appointment
// still open three days after its time closes on its own. Emergencies are never requested
// here: the app tells people to call 1122 or go to the emergency department.
const mongoose = require("mongoose");
const CareRequest = require("../../models/hospitalCareRequestModel");
const Department = require("../../models/hospitalDepartmentModel");
const Hospital = require("../../models/hospitalModel");
const Branch = require("../../models/organizationBranchModel");
const Organization = require("../../models/organizationModel");
const Membership = require("../../models/organizationMembershipModel");
const User = require("../../models/userMode");
const members = require("./members");
const activity = require("./activity");
const care = require("./hospitalCare");
const cat = require("./hospitalCatalogue");
const v = require("./validation");
const { ApplicationError } = require("./applications");
const { validatePhone } = require("../../utils/phone");

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const LIMITS = Object.freeze({
  openPerPerson: 5,
  answerHours: { appointment: 48, enquiry: 48, bed: 2 },
  bookAheadDays: 60,
  scheduleAheadDays: 90,
  holdHoursMax: 12,
  // An accepted appointment still open this long after its time closes on its own.
  closeAfterDays: 3,
});
const REQUESTER_CANCELLABLE = ["pending", "accepted"];

const isId = (x) => mongoose.isValidObjectId(x);
const same = (a, b) => String(a) === String(b);
const str = (x) => (typeof x === "string" ? x.trim().replace(/\s+/g, " ") : "");
const text = (x) => (typeof x === "string" ? x.trim() : "");
const nameOf = (u) => String((u && u.name) || "Someone");

let notifier = null;
/** Tests capture notifications here instead of sending them. */
function setNotifier(fn) {
  notifier = fn;
}
async function notify(n) {
  if (notifier) return notifier(n);
  return require("../../controllers/notificationController").createNotification(n).catch(() => {});
}

const requesterLink = (r) => `/hospital-request/${r._id}`;
const staffLink = (r) => `/organization/care-requests/${r.organizationId}?id=${r._id}`;

async function notifyRequester(r, title, message) {
  await notify({ userId: r.requesterId, title, message, link: requesterLink(r), category: "requests", data: { careRequestId: String(r._id) } });
}

/** Members who answer patient requests at this branch. */
async function notifyStaff(r, { title, message, exceptUserId = null, critical = false }) {
  const ms = await Membership.find({ organizationId: r.organizationId, status: "active" }).select("userId role branchIds").lean();
  for (const m of ms) {
    if (!members.roleCan(m.role, "intake.view", "hospital") || !members.coversBranch(m, r.branchId)) continue;
    if (exceptUserId && same(m.userId, exceptUserId)) continue;
    await notify({ userId: m.userId, title, message, link: staffLink(r), category: "requests", data: { organizationId: String(r.organizationId), careRequestId: String(r._id) }, critical });
  }
}

// ---- views -------------------------------------------------------------------------------

function historyView(r) {
  return (r.history || []).map((h) => ({ status: h.status, at: h.at, by: h.by, byName: h.by === "requester" ? "" : h.byName, note: h.note }));
}

function requesterView(r, { branch = null } = {}) {
  const accepted = ["accepted", "completed", "answered"].includes(r.status);
  return {
    id: String(r._id),
    listingId: String(r.listingId),
    hospitalName: r.hospitalName,
    departmentName: r.departmentName,
    serviceKey: r.serviceKey,
    serviceName: r.serviceName,
    mode: r.mode,
    bedKind: r.bedKind,
    status: r.status,
    patient: r.patient,
    contactPhone: r.contactPhone,
    note: r.note,
    preferredDate: r.preferredDate,
    preferredWindow: r.preferredWindow,
    hasReferral: r.hasReferral,
    scheduledAt: r.scheduledAt,
    holdUntil: r.holdUntil,
    instructions: r.instructions,
    answer: r.answer,
    declineReason: r.declineReason,
    cancelReason: r.cancelReason,
    cancelledBy: r.cancelledBy,
    staffNote: ["declined", "cancelled"].includes(r.status) ? r.staffNote : "",
    expiresAt: r.status === "pending" ? r.expiresAt : null,
    // The branch's phone and place once the hospital has accepted, so the patient can find it.
    branch: branch ? { name: branch.name, phone: accepted ? branch.phone : "", address: accepted ? [branch.address.fullAddress, branch.address.city].filter(Boolean).join(", ") : "", location: accepted && branch.location ? branch.location : null } : null,
    canCancel: REQUESTER_CANCELLABLE.includes(r.status),
    history: historyView(r),
    createdAt: r.createdAt,
    respondedAt: r.respondedAt,
    endedAt: r.endedAt,
    revision: r.revision,
  };
}

function staffView(r, { canManage = false, branchName = "", now = Date.now() } = {}) {
  const pending = r.status === "pending";
  const accepted = r.status === "accepted";
  return {
    id: String(r._id),
    branchId: String(r.branchId),
    branchName,
    departmentId: String(r.departmentId),
    departmentName: r.departmentName,
    serviceId: String(r.serviceId),
    serviceKey: r.serviceKey,
    serviceName: r.serviceName,
    mode: r.mode,
    bedKind: r.bedKind,
    status: r.status,
    requesterName: r.requesterName,
    contactPhone: r.contactPhone,
    patient: r.patient,
    note: r.note,
    preferredDate: r.preferredDate,
    preferredWindow: r.preferredWindow,
    hasReferral: r.hasReferral,
    scheduledAt: r.scheduledAt,
    holdUntil: r.holdUntil,
    instructions: r.instructions,
    answer: r.answer,
    declineReason: r.declineReason,
    cancelReason: r.cancelReason,
    cancelledBy: r.cancelledBy,
    staffNote: r.staffNote,
    respondedByName: r.respondedByName,
    expiresAt: pending ? r.expiresAt : null,
    canManage,
    actions: canManage
      ? pending
        ? ["accept", "decline"]
        : accepted
          ? ["complete", ...(r.mode === "appointment" && r.scheduledAt && new Date(r.scheduledAt).getTime() > now ? [] : ["no_show"]), "cancel"]
          : []
      : [],
    history: historyView(r),
    createdAt: r.createdAt,
    respondedAt: r.respondedAt,
    endedAt: r.endedAt,
    revision: r.revision,
  };
}

/** Admins see timings, the service and the outcome: no names, phones or notes. */
function adminView(r, branchName = "") {
  return {
    id: String(r._id),
    organizationId: String(r.organizationId),
    hospitalName: r.hospitalName,
    branch: branchName,
    departmentName: r.departmentName,
    serviceName: r.serviceName,
    mode: r.mode,
    status: r.status,
    declineReason: r.declineReason,
    cancelledBy: r.cancelledBy,
    createdAt: r.createdAt,
    respondedAt: r.respondedAt,
    endedAt: r.endedAt,
    answerMinutes: r.respondedAt ? Math.round((new Date(r.respondedAt) - new Date(r.createdAt)) / 60000) : null,
  };
}

// ---- requester ---------------------------------------------------------------------------

/** A listing that takes requests, and the service asked for. */
async function requestable(body) {
  if (!isId(body.listingId)) throw new ApplicationError(404, "NOT_FOUND", "Hospital not found.");
  const l = await Hospital.findById(body.listingId).lean();
  if (!l || !l.organizationId || !l.branchId) throw new ApplicationError(404, "NOT_FOUND", "Hospital not found.");
  if (l.isVerified !== true || l.isSuspended === true) throw new ApplicationError(409, "NOT_AVAILABLE", "This hospital isn't taking requests right now.");
  const [org, branch] = await Promise.all([Organization.findById(l.organizationId).lean(), Branch.findById(l.branchId).lean()]);
  if (!org || org.status !== "verified" || org.type !== "hospital" || !branch || branch.status !== "active") {
    throw new ApplicationError(409, "NOT_AVAILABLE", "This hospital isn't taking requests right now.");
  }
  if (!isId(body.departmentId) || !isId(body.serviceId)) throw new ApplicationError(400, "VALIDATION_FAILED", "Choose a service.", { serviceId: "Choose a service." });
  const d = await Department.findOne({ _id: body.departmentId, branchId: branch._id, current: true }).lean();
  const s = d && (d.services || []).find((x) => same(x._id, body.serviceId) && !x.removedAt);
  if (!s) throw new ApplicationError(404, "NOT_FOUND", "This service isn't offered here any more.");
  const mode = cat.serviceMode(s);
  if (mode === "emergency") throw new ApplicationError(409, "EMERGENCY_CALL", "For an emergency, call 1122 or go straight to the emergency department.");
  if (!s.accepting) throw new ApplicationError(409, "NOT_ACCEPTING", "This service doesn't take requests in the app. Call the hospital.");
  if (s.availability === "unavailable") throw new ApplicationError(409, "SERVICE_UNAVAILABLE", "This service isn't available right now. Try another hospital or call them.");
  return { listing: l, org, branch, d, s, mode };
}

async function create(user, body = {}, { now = Date.now() } = {}) {
  const errors = {};
  const p = body.patient || {};
  const patient = { name: str(p.name).slice(0, 60), age: null, sex: CareRequest.SEXES.includes(p.sex) ? p.sex : "", relation: CareRequest.RELATIONS.includes(p.relation) ? p.relation : "self" };
  if (patient.name.length < 2) errors["patient.name"] = "Enter the patient's name.";
  if (p.age !== undefined && p.age !== null && p.age !== "") {
    const age = Number(p.age);
    if (!Number.isInteger(age) || age < 0 || age > 120) errors["patient.age"] = "Enter the age in years.";
    else patient.age = age;
  }
  const phone = validatePhone(body.contactPhone);
  if (phone.error) errors.contactPhone = phone.error;
  const note = text(body.note).slice(0, 500);
  if (Object.keys(errors).length) throw new ApplicationError(400, "VALIDATION_FAILED", Object.values(errors)[0], errors);

  const { listing, org, branch, d, s, mode } = await requestable(body);
  const extra = { preferredDate: "", preferredWindow: "", bedKind: "" };
  const today = v.pktToday(now);
  if (mode === "appointment") {
    const day = typeof body.preferredDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.preferredDate) ? body.preferredDate : "";
    const last = v.pktToday(now + LIMITS.bookAheadDays * DAY);
    if (!day || day < today || day > last) errors.preferredDate = `Choose a day from today to ${LIMITS.bookAheadDays} days ahead.`;
    extra.preferredDate = day;
    extra.preferredWindow = cat.WINDOWS.includes(body.preferredWindow) ? body.preferredWindow : "any";
  } else if (mode === "bed") {
    extra.bedKind = cat.serviceBed(s) || "general";
  } else if (note.length < 5) errors.note = "Write your question.";
  if (s.needsReferral && body.hasReferral !== true) errors.hasReferral = "This service needs a doctor's referral. Get one first, then ask again.";
  if (Object.keys(errors).length) throw new ApplicationError(400, "VALIDATION_FAILED", Object.values(errors)[0], errors);

  const { isBlockedBetween } = require("../../utils/blocks");
  if (await isBlockedBetween(user._id, listing.user)) throw new ApplicationError(403, "BLOCKED", "This hospital isn't available to you.");
  await expireDue({ now, requesterId: user._id });
  const open = await CareRequest.countDocuments({ requesterId: user._id, open: true });
  if (open >= LIMITS.openPerPerson) throw new ApplicationError(409, "TOO_MANY_OPEN", `You have ${open} requests open. Wait for answers or cancel one first.`);
  const me = await User.findById(user._id).select("name").lean();
  let r;
  try {
    r = await CareRequest.create({
      requesterId: user._id,
      requesterName: (me && me.name) || "",
      contactPhone: phone.value,
      patient,
      note,
      organizationId: org._id,
      branchId: branch._id,
      listingId: listing._id,
      hospitalName: listing.name,
      departmentId: d._id,
      departmentName: cat.departmentLabel(d),
      serviceId: s._id,
      serviceKey: s.key,
      serviceName: cat.serviceLabel(s),
      mode,
      hasReferral: body.hasReferral === true,
      ...extra,
      expiresAt: new Date(now + LIMITS.answerHours[mode] * HOUR),
      history: [{ status: "pending", at: new Date(now), by: "requester" }],
    });
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "DUPLICATE_REQUEST", "You already asked this hospital for this service. Wait for their answer or cancel it first.");
    throw err;
  }
  const what = mode === "bed" ? `${cat.BEDS[extra.bedKind] || "A"} bed needed` : mode === "enquiry" ? `Question about ${r.serviceName}` : `${r.serviceName} requested`;
  await notifyStaff(r, { title: what, message: `${r.departmentName}. Answer within ${LIMITS.answerHours[mode]} hours.`, critical: mode === "bed" });
  await activity.record({ organizationId: org._id, branchId: branch._id, type: "care_request_received", data: { requestId: String(r._id), service: r.serviceName, mode } });
  return requesterView(r.toObject(), { branch });
}

async function mine(user, { now = Date.now() } = {}) {
  await expireDue({ now, requesterId: user._id });
  const rows = await CareRequest.find({ requesterId: user._id }).sort({ createdAt: -1 }).limit(50).lean();
  const branches = await Branch.find({ _id: { $in: rows.map((r) => r.branchId) } }).select("name phone address location").lean();
  return rows.map((r) => requesterView(r, { branch: branches.find((b) => same(b._id, r.branchId)) }));
}

async function getForRequester(user, id, { now = Date.now() } = {}) {
  if (!isId(id)) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  await expireDue({ now, requesterId: user._id });
  const r = await CareRequest.findOne({ _id: id, requesterId: user._id }).lean();
  if (!r) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  const branch = await Branch.findById(r.branchId).select("name phone address location").lean();
  return requesterView(r, { branch });
}

async function cancelByRequester(user, id, body = {}, { now = Date.now() } = {}) {
  if (!isId(id)) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  const r = await CareRequest.findOne({ _id: id, requesterId: user._id }).lean();
  if (!r) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  if (!REQUESTER_CANCELLABLE.includes(r.status)) throw new ApplicationError(409, "ALREADY_CLOSED", "This request is already closed.");
  const reason = CareRequest.CANCEL_REASONS.includes(body.reason) ? body.reason : "not_needed";
  const next = await transition(r, REQUESTER_CANCELLABLE, "cancelled", { by: "requester" }, { set: { cancelReason: reason, cancelledBy: "requester" }, now });
  await notifyStaff(next, { title: "Request cancelled", message: `${next.serviceName}: the patient cancelled (${reason.replace(/_/g, " ")}).` });
  await activity.record({ organizationId: r.organizationId, branchId: r.branchId, type: "care_request_cancelled", data: { requestId: String(r._id), by: "requester", reason } });
  const branch = await Branch.findById(r.branchId).select("name phone address location").lean();
  return requesterView(next, { branch });
}

/** The requester's account is being deleted: their open requests end and staff are told. */
async function closeForRequester(requesterId, { now = Date.now() } = {}) {
  for (const r of await CareRequest.find({ requesterId, status: { $in: REQUESTER_CANCELLABLE } }).lean()) {
    const next = await transition(r, REQUESTER_CANCELLABLE, "cancelled", { by: "system" }, { set: { cancelReason: "account_deleted", cancelledBy: "system" }, note: "account_deleted", now }).catch((err) => {
      if (err.code !== "STALE") throw err;
    });
    if (!next) continue; // it ended or moved on at this moment
    await notifyStaff(next, { title: "Request cancelled", message: `${next.serviceName}: the requester deleted their account, so this request ended.` });
    await activity.record({ organizationId: next.organizationId, branchId: next.branchId, type: "care_request_cancelled", data: { requestId: String(next._id), by: "system", reason: "account_deleted" } });
  }
}

// ---- shared ------------------------------------------------------------------------------

/** Moves a request on, only if nobody else did first. */
async function transition(r, from, to, actor, { set = {}, note = "", revision, now = Date.now() } = {}) {
  const filter = { _id: r._id, status: { $in: [].concat(from) } };
  if (revision !== undefined && revision !== null && revision !== "") filter.revision = Number(revision);
  const ended = !CareRequest.OPEN_STATUSES.includes(to);
  const next = await CareRequest.findOneAndUpdate(
    filter,
    {
      $set: { status: to, open: !ended, ...(ended ? { endedAt: new Date(now) } : {}), ...set },
      $push: { history: { status: to, at: new Date(now), by: actor.by, byName: actor.user ? nameOf(actor.user) : "", note } },
      $inc: { revision: 1 },
    },
    { new: true, runValidators: true },
  ).lean();
  if (!next) {
    const fresh = await CareRequest.findById(r._id).select("status").lean();
    throw new ApplicationError(409, "STALE", fresh && fresh.status !== r.status ? "Someone already answered this request." : "This request changed. Reload it.");
  }
  return next;
}

// ---- staff -----------------------------------------------------------------------------------

async function staffAccess(user, orgId, permission, id) {
  if (!isId(id)) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  const pre = await care.access(user, orgId, permission);
  const r = await CareRequest.findOne({ _id: id, organizationId: pre.org._id }).lean();
  if (!r) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  const ctx = await care.access(user, orgId, permission, r.branchId);
  const me = await User.findById(user._id).select("name").lean();
  return { ...ctx, r, me: me || { name: "" } };
}

async function list(user, orgId, { branchId = null, status = "open", before = null, limit = 30, now = Date.now() } = {}) {
  const { membership, org } = await care.access(user, orgId, "intake.view", branchId);
  await expireDue({ now, organizationId: org._id });
  const filter = { organizationId: org._id };
  if (branchId) filter.branchId = branchId;
  else if ((membership.branchIds || []).length) filter.branchId = { $in: membership.branchIds };
  if (status === "open") filter.open = true;
  else if (status === "closed") filter.open = false;
  else if (CareRequest.STATUSES.includes(status)) filter.status = status;
  if (before && isId(before)) {
    const last = await CareRequest.findById(before).select("createdAt").lean();
    if (last) filter.$or = [{ createdAt: { $lt: last.createdAt } }, { createdAt: last.createdAt, _id: { $lt: last._id } }];
  }
  const n = Math.min(100, Math.max(1, Number(limit) || 30));
  // Open requests: oldest first (who has waited longest). History: newest first.
  const sort = status === "open" || status === "pending" ? { createdAt: 1, _id: 1 } : { createdAt: -1, _id: -1 };
  const rows = await CareRequest.find(filter).sort(sort).limit(n + 1).lean();
  const branches = await Branch.find({ _id: { $in: rows.map((r) => r.branchId) } }).select("name").lean();
  const bn = (id) => (branches.find((b) => same(b._id, id)) || {}).name || "";
  const canManage = members.roleCan(membership.role, "intake.manage", "hospital") && org.status === "verified";
  const counts = await CareRequest.aggregate([
    { $match: { organizationId: org._id, open: true, ...(filter.branchId ? { branchId: filter.branchId } : {}) } },
    { $group: { _id: "$status", n: { $sum: 1 } } },
  ]);
  return {
    items: rows.slice(0, n).map((r) => staffView(r, { canManage, branchName: bn(r.branchId), now })),
    hasMore: rows.length > n,
    counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
    declineReasons: CareRequest.DECLINE_REASONS,
    holdHoursMax: LIMITS.holdHoursMax,
  };
}

async function get(user, orgId, id, { now = Date.now() } = {}) {
  await expireDue({ now, requestId: id });
  const { membership, org, r } = await staffAccess(user, orgId, "intake.view", id);
  const branch = await Branch.findById(r.branchId).select("name").lean();
  return staffView(r, { canManage: members.roleCan(membership.role, "intake.manage", "hospital") && org.status === "verified", branchName: branch ? branch.name : "", now });
}

function requireActive(org) {
  if (org.status !== "verified") throw new ApplicationError(423, "SUSPENDED", "This hospital is suspended and can't answer requests.");
}

async function accept(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  await expireDue({ now, requestId: id });
  const { org, r, me } = await staffAccess(user, orgId, "intake.manage", id);
  requireActive(org);
  if (r.status !== "pending") throw new ApplicationError(409, "STALE", "Someone already answered this request.");
  const errors = {};
  const set = { respondedAt: new Date(now), respondedByName: me.name || "" };
  const instructions = text(body.instructions).slice(0, 500);
  let to = "accepted";
  let message = "";
  if (r.mode === "appointment") {
    const at = body.scheduledAt ? new Date(body.scheduledAt) : null;
    if (!at || Number.isNaN(at.getTime()) || at.getTime() <= now || at.getTime() > now + LIMITS.scheduleAheadDays * DAY) errors.scheduledAt = `Choose a time in the next ${LIMITS.scheduleAheadDays} days.`;
    else set.scheduledAt = at;
    set.instructions = instructions;
    message = "Your appointment is booked. Open it for the time and the hospital's directions.";
  } else if (r.mode === "bed") {
    const hours = Number(body.holdHours);
    if (!Number.isInteger(hours) || hours < 1 || hours > LIMITS.holdHoursMax) errors.holdHours = `Hold the bed for 1 to ${LIMITS.holdHoursMax} hours.`;
    else set.holdUntil = new Date(now + hours * HOUR);
    set.instructions = instructions;
    message = `A bed is held for you for ${hours} hour${hours === 1 ? "" : "s"}. Go to the hospital now and show this request.`;
  } else {
    const answer = text(body.answer).slice(0, 1000);
    if (answer.length < 5) errors.answer = "Write the answer.";
    set.answer = answer;
    to = "answered";
    message = "The hospital answered your question.";
  }
  if (Object.keys(errors).length) throw new ApplicationError(400, "VALIDATION_FAILED", Object.values(errors)[0], errors);
  const next = await transition(r, "pending", to, { by: "staff", user: me }, { set, revision: body.revision, now });
  await notifyRequester(next, to === "answered" ? `${next.hospitalName} answered` : `${next.serviceName} accepted`, message);
  await notifyStaff(next, { title: "Request answered", message: `${me.name || "A colleague"} answered the ${next.serviceName} request.`, exceptUserId: user._id });
  await activity.record({ organizationId: org._id, branchId: r.branchId, type: to === "answered" ? "care_request_answered" : "care_request_accepted", actor: user, data: { requestId: String(r._id), service: r.serviceName } });
  return staffView(next, { canManage: true, now });
}

async function decline(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  await expireDue({ now, requestId: id });
  const { org, r, me } = await staffAccess(user, orgId, "intake.manage", id);
  requireActive(org);
  const reason = body.reason;
  if (!CareRequest.DECLINE_REASONS.includes(reason)) throw new ApplicationError(400, "VALIDATION_FAILED", "Choose a reason.", { reason: "Choose a reason." });
  const note = str(body.note).slice(0, 300);
  if (reason === "other" && note.length < 5) throw new ApplicationError(400, "VALIDATION_FAILED", "Say why, so the patient knows what to do.", { note: "Say why, so the patient knows what to do." });
  const next = await transition(r, "pending", "declined", { by: "staff", user: me }, { set: { declineReason: reason, staffNote: note, respondedAt: new Date(now), respondedByName: me.name || "" }, note, revision: body.revision, now });
  await notifyRequester(next, `${next.hospitalName} can't help with this`, `Your ${next.serviceName} request was declined. You can ask another hospital.`);
  await activity.record({ organizationId: org._id, branchId: r.branchId, type: "care_request_declined", actor: user, data: { requestId: String(r._id), service: r.serviceName, reason } });
  return staffView(next, { canManage: true, now });
}

async function complete(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  const { org, r, me } = await staffAccess(user, orgId, "intake.manage", id);
  requireActive(org);
  const next = await transition(r, "accepted", "completed", { by: "staff", user: me }, { revision: body.revision, now });
  await activity.record({ organizationId: org._id, branchId: r.branchId, type: "care_request_completed", actor: user, data: { requestId: String(r._id), service: r.serviceName } });
  return staffView(next, { canManage: true, now });
}

async function noShow(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  const { org, r, me } = await staffAccess(user, orgId, "intake.manage", id);
  requireActive(org);
  if (r.status === "accepted" && r.mode === "appointment" && r.scheduledAt && new Date(r.scheduledAt).getTime() > now) {
    throw new ApplicationError(409, "TOO_EARLY", "The appointment time hasn't come yet.");
  }
  const next = await transition(r, "accepted", "no_show", { by: "staff", user: me }, { revision: body.revision, now });
  await notifyRequester(next, "Marked as didn't come", `${next.hospitalName} marked your ${next.serviceName} as missed. Ask again if you still need it.`);
  await activity.record({ organizationId: org._id, branchId: r.branchId, type: "care_request_no_show", actor: user, data: { requestId: String(r._id), service: r.serviceName } });
  return staffView(next, { canManage: true, now });
}

async function cancelByStaff(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  const { org, r, me } = await staffAccess(user, orgId, "intake.manage", id);
  const note = str(body.note).slice(0, 300);
  if (note.length < 5) throw new ApplicationError(400, "VALIDATION_FAILED", "Tell the patient why.", { note: "Tell the patient why." });
  const next = await transition(r, "accepted", "cancelled", { by: "staff", user: me }, { set: { cancelledBy: "staff", cancelReason: "staff", staffNote: note }, note, revision: body.revision, now });
  await notifyRequester(next, `${next.hospitalName} cancelled`, `Your ${next.serviceName} was cancelled: ${note}`);
  await activity.record({ organizationId: org._id, branchId: r.branchId, type: "care_request_cancelled", actor: user, data: { requestId: String(r._id), by: "staff" } });
  return staffView(next, { canManage: true, now });
}

// ---- system ----------------------------------------------------------------------------------

/**
 * Expires pending requests nobody answered, ends bed holds that ran out and closes
 * appointments left open long after their time. Runs every few minutes and on reads.
 */
async function expireDue({ now = Date.now(), requesterId = null, organizationId = null, requestId = null, limit = 300 } = {}) {
  const scope = {};
  if (requesterId) scope.requesterId = requesterId;
  if (organizationId) scope.organizationId = organizationId;
  if (requestId) {
    if (!isId(requestId)) return 0;
    scope._id = requestId;
  }
  const at = new Date(now);
  const due = await CareRequest.find({
    ...scope,
    $or: [
      { status: "pending", expiresAt: { $lte: at } },
      { status: "accepted", mode: "bed", holdUntil: { $lte: at } },
      { status: "accepted", mode: "appointment", scheduledAt: { $lte: new Date(now - LIMITS.closeAfterDays * DAY) } },
    ],
  })
    .limit(limit)
    .lean();
  let n = 0;
  for (const r of due) {
    const pending = r.status === "pending";
    const reason = pending ? "no_answer" : r.mode === "bed" ? "hold_ended" : "not_closed";
    const next = await CareRequest.findOneAndUpdate(
      { _id: r._id, status: r.status, revision: r.revision },
      { $set: { status: "expired", open: false, endedAt: at, cancelReason: reason }, $push: { history: { status: "expired", at, by: "system", note: reason } }, $inc: { revision: 1 } },
      { new: true },
    ).lean();
    if (!next) continue;
    n += 1;
    if (pending) {
      await notifyRequester(next, "No answer yet", `${next.hospitalName} didn't answer your ${next.serviceName} request in time. Try another hospital or call them.`);
      await notifyStaff(next, { title: "Request missed", message: `A ${next.serviceName} request expired without an answer.` });
    } else if (reason === "hold_ended") {
      await notifyRequester(next, "Bed hold ended", `The bed ${next.hospitalName} held for you was released.`);
    }
    await activity.record({ organizationId: next.organizationId, branchId: next.branchId, type: "care_request_expired", data: { requestId: String(next._id), reason } });
  }
  return n;
}

/** Ends requests that can't go on, telling the patients. */
async function closeWhere(filter, reason, { now = Date.now() } = {}) {
  const open = await CareRequest.find({ ...filter, open: true }).lean();
  let n = 0;
  for (const r of open) {
    const next = await CareRequest.findOneAndUpdate(
      { _id: r._id, status: r.status },
      { $set: { status: "cancelled", open: false, cancelledBy: "system", cancelReason: reason, endedAt: new Date(now) }, $push: { history: { status: "cancelled", at: new Date(now), by: "system", note: reason } }, $inc: { revision: 1 } },
      { new: true },
    ).lean();
    if (!next) continue;
    n += 1;
    await notifyRequester(next, "Request closed", `${next.hospitalName} can't take your ${next.serviceName} request any more. Please ask another hospital.`);
  }
  return n;
}

/** A suspended hospital: requests nobody answered yet close; accepted ones stand. */
async function closeWaiting(organizationId, reason, { now = Date.now() } = {}) {
  return closeWhere({ organizationId, status: "pending" }, reason, { now });
}

/** A branch closed: all its open requests end. */
async function closeForBranch(branchId, reason, { now = Date.now() } = {}) {
  return closeWhere({ branchId }, reason, { now });
}

/** Figures for the dashboard. */
async function summary(orgId, branchIds = null, { now = Date.now() } = {}) {
  const f = { organizationId: orgId };
  if (branchIds && branchIds.length) f.branchId = { $in: branchIds };
  const since = new Date(new Date(`${v.pktToday(now)}T00:00:00+05:00`).getTime());
  const [waiting, oldest, accepted, today, missed] = await Promise.all([
    CareRequest.countDocuments({ ...f, status: "pending" }),
    CareRequest.findOne({ ...f, status: "pending" }).sort({ createdAt: 1 }).select("createdAt").lean(),
    CareRequest.countDocuments({ ...f, status: "accepted" }),
    CareRequest.countDocuments({ ...f, createdAt: { $gte: since } }),
    CareRequest.countDocuments({ ...f, status: "expired", cancelReason: "no_answer", endedAt: { $gte: since } }),
  ]);
  const beds = await CareRequest.countDocuments({ ...f, status: "pending", mode: "bed" });
  return { waiting, waitingBeds: beds, oldestWaitingAt: oldest ? oldest.createdAt : null, accepted, receivedToday: today, missedToday: missed };
}

module.exports = {
  LIMITS,
  setNotifier,
  requesterView,
  staffView,
  adminView,
  create,
  mine,
  getForRequester,
  cancelByRequester,
  list,
  get,
  accept,
  decline,
  complete,
  noShow,
  cancelByStaff,
  expireDue,
  closeWhere,
  closeWaiting,
  closeForBranch,
  closeForRequester,
  summary,
};
