// Asking a blood bank for blood, from "Sent" to "Collected". One record is a request while
// nothing is set aside, and a reservation once bags are held.
//
// Every step runs in one transaction with the bags it touches and the repeat-tap key, and
// only from the statuses it is allowed from. Two people acting at the same moment: the
// first wins and the second is told what happened.
const crypto = require("crypto");
const mongoose = require("mongoose");
const Request = require("../../models/bloodBankRequestModel");
const Requester = require("../../models/bloodRequesterModel");
const Unit = require("../../models/bloodUnitModel");
const Batch = require("../../models/bloodBatchModel");
const Membership = require("../../models/organizationMembershipModel");
const Organization = require("../../models/organizationModel");
const Branch = require("../../models/organizationBranchModel");
const members = require("../organizations/members");
const activity = require("../organizations/activity");
const { ApplicationError } = require("../organizations/applications");
const v = require("../organizations/validation");
const { validatePhone } = require("../../utils/phone");
const { isBlockedBetween } = require("../../utils/blocks");
const { once, run } = require("./transaction");
const { ready } = require("./setup");
const { DAY, invalid, text } = require("./rules");
const { mayServe, requireServing, collectionsStopped } = require("./serving");
const settings = require("./settings");
const holds = require("./holds");
const alerts = require("./alerts");

const { BLOOD_GROUPS, COMPONENTS } = Batch;
const { WAITING, RESERVED, CLOSED, ANY_COMPONENT, URGENCIES } = Request;
const MINUTE = 60 * 1000;
const PKT_MS = 5 * 3600 * 1000;
const MAX_REQUEST_UNITS = 20;
const MAX_QUESTIONS = 10;
const SHORTEST_HOLD = 5; // minutes
const PAGE = 20;
// Why a bank can't provide: before a hold, or after one.
const DECLINE_REASONS = Object.freeze(["no_stock", "needs_doctor_paper", "cannot_reach", "outside_hours", "bag_problem", "other"]);
const isId = (x) => mongoose.isValidObjectId(x);
const notFound = () => new ApplicationError(404, "NOT_FOUND", "Request not found.");
const pickText = (x, max) => text(x, max).replace(/\s+/g, " ");

const NUMBER_LETTERS = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // none that look alike
const newNumber = () => `BB-${Array.from({ length: 6 }, () => NUMBER_LETTERS[crypto.randomInt(NUMBER_LETTERS.length)]).join("")}`;
const newCode = () => String(crypto.randomInt(10000)).padStart(4, "0");

// ---- one step -----------------------------------------------------------------------------

const WHAT_HAPPENED = {
  sent: "This request is waiting for the bank.",
  checking: "The bank is checking this request.",
  needs_info: "The bank is waiting for an answer from the person who asked.",
  held: "Blood is already held for this request.",
  ready: "This blood is ready to collect.",
  collected: "This blood was already collected.",
  cancelled: "The person who asked cancelled this request.",
  not_provided: "The bank already closed this request.",
  not_answered: "This request closed because nobody answered in time.",
  not_collected: "The time to collect this blood has ended.",
};

/** The request, if it is in one of `allowed` and its time hasn't run out. */
async function take(session, filter, allowed, now) {
  const r = await Request.findOne(filter).session(session).lean();
  if (!r) throw notFound();
  if (r.open && r.dueAt && +r.dueAt <= now) throw new ApplicationError(409, "TIME_ENDED", RESERVED.includes(r.status) ? WHAT_HAPPENED.not_collected : WHAT_HAPPENED.not_answered);
  if (!allowed.includes(r.status)) throw new ApplicationError(409, "ALREADY_CHANGED", WHAT_HAPPENED[r.status]);
  return r;
}

/** Saves the step, its line in the request's history and the alerts about it. */
async function save(session, r, type, { status = r.status, set = {}, by, user = null, now, ...line }) {
  const next = await Request.findOneAndUpdate(
    { _id: r._id, revision: r.revision },
    {
      $set: { ...set, status },
      $inc: { revision: 1 },
      $push: { history: { type, status, at: new Date(now), by, byId: user ? user._id : null, byName: user && by === "staff" ? String(user.name || "").slice(0, 120) : "", ...line } },
    },
    { new: true, session },
  ).lean();
  if (!next) throw new ApplicationError(409, "ALREADY_CHANGED", "This request just changed. Reload it.");
  await alerts.queue(session, type, r, next, now);
  return next;
}

/** What every closed request looks like: no deadline, no code. */
const closing = (now, reason, note = "") => ({ open: false, dueAt: null, nextAlertAt: null, code: "", answerMsLeft: null, closedAt: new Date(now), closedReason: reason, closedNote: note });

/**
 * Runs a step once per key. The stored answer holds only the request's id, so no phone
 * number or code is copied into the key records.
 */
async function perform({ user, key, action, input, requestId, now }, work) {
  try {
    const { result, replayed } = await once({ actorId: user._id, key, action, input: { requestId, ...input }, now }, async (session) => {
      const { request } = await work(session);
      return { id: request._id };
    });
    const r = await Request.findById(result.id).lean();
    if (!r) throw notFound();
    if (!replayed) alerts.flush(r._id, now);
    return { r, replayed };
  } catch (err) {
    // The time ran out and the job hasn't come by yet: close it now, so everyone sees it.
    if (err.code === "TIME_ENDED" && requestId) await closeDue(requestId, now);
    throw err;
  }
}

const log = (r, type, actor, data = {}) =>
  activity.record({ organizationId: r.organizationId, branchId: r.branchId, type, actor, data: { requestId: String(r._id), number: r.number, bloodGroup: r.bloodGroup, units: r.units, ...data } });

// ---- what each side sees ------------------------------------------------------------------

const placeOf = (branch) => branch && {
  name: branch.name, phone: branch.phone, city: branch.address.city, address: branch.address.fullAddress, location: branch.location,
  open24h: !!branch.open24h, openMinutes: branch.openMinutes, closeMinutes: branch.closeMinutes, operatingDays: branch.operatingDays,
};

/** For the person who asked: plain facts, no staff names, bag numbers or internal notes. */
function requesterView(r, branch = null) {
  const reserved = RESERVED.includes(r.status);
  return {
    id: String(r._id), number: r.number, bankName: r.bankName, branchName: r.branchName, branchId: String(r.branchId), organizationId: String(r.organizationId),
    bloodGroup: r.bloodGroup, component: r.component, units: r.units, urgency: r.urgency, neededOn: r.neededOn,
    contactName: r.contactName, contactPhone: r.contactPhone, hospital: r.hospital,
    status: r.status, open: r.open, stage: WAITING.includes(r.status) ? "request" : reserved ? "reservation" : "closed",
    sentAt: r.createdAt, openedAt: r.openedAt,
    questions: r.questions.map((q) => ({ text: q.text, askedAt: q.askedAt, answer: q.answer, answeredAt: q.answeredAt })),
    heldUnits: r.heldUnits, heldComponent: r.heldComponent, holdUntil: r.holdUntil, code: reserved ? r.code : "",
    collectedUnits: r.collectedUnits, closedAt: r.closedAt, closedReason: r.closedReason,
    // What the bank wrote for the person, only when the bank closed it.
    closedNote: r.status === "not_provided" ? r.closedNote : "",
    history: r.history.map((x) => ({ type: x.type, status: x.status, at: x.at, by: x.by })),
    canCancel: r.open, canEditContact: r.open, canAnswer: r.status === "needs_info",
    place: placeOf(branch),
  };
}

// What staff may still do with blood that is already held when the bank may not serve.
const FINISHING = ["ready", "handover", "change", "decline"];
const ACTIONS = {
  sent: ["open", "hold", "ask", "decline"],
  checking: ["hold", "ask", "decline"],
  needs_info: ["hold", "ask", "decline"],
  held: ["ready", "change", "extend", "decline"],
  ready: ["handover", "change", "extend", "decline"],
};

/**
 * For staff. Those who answer requests see how to reach the person; the stock officer sees
 * only what blood is needed. Never the code: the person shows it at the counter.
 */
function staffView(r, { canManage, canAct, canFinish, now }) {
  const may = (a) => canAct || (canFinish && RESERVED.includes(r.status) && FINISHING.includes(a));
  const base = {
    id: String(r._id), number: r.number, branchId: String(r.branchId), bloodGroup: r.bloodGroup, component: r.component, units: r.units, urgency: r.urgency, neededOn: r.neededOn,
    status: r.status, open: r.open, stage: WAITING.includes(r.status) ? "request" : RESERVED.includes(r.status) ? "reservation" : "closed",
    sentAt: r.createdAt, openedAt: r.openedAt, dueAt: r.dueAt, heldUnits: r.heldUnits, heldComponent: r.heldComponent, heldAt: r.heldAt, holdUntil: r.holdUntil,
    collectedUnits: r.collectedUnits, closedAt: r.closedAt, closedReason: r.closedReason,
    actions: (ACTIONS[r.status] || []).filter(may),
  };
  if (!canManage) return base;
  const reachable = r.open || (r.closedAt && now - r.closedAt < (r.limits.contactDays || 30) * DAY);
  return {
    ...base,
    contactName: r.contactName, hospital: r.hospital, contactPhone: reachable ? r.contactPhone : "",
    questions: r.questions, closedNote: r.closedNote, collectedBy: r.collectedBy,
    history: r.history.map(({ byId, ...x }) => x),
  };
}

// ---- the person who asks ------------------------------------------------------------------

function contactOf(body, errors) {
  const phone = validatePhone(body.contactPhone);
  if (phone.error) errors.contactPhone = phone.error;
  return { contactPhone: phone.value || "", contactName: pickText(body.contactName, 80), hospital: pickText(body.hospital, 120) };
}

function validateRequest(body, now) {
  const errors = {};
  const out = { bloodGroup: String(body.bloodGroup || ""), component: String(body.component || ""), units: Number(body.units), urgency: String(body.urgency || ""), neededOn: "" };
  if (!isId(body.branchId)) errors.branchId = "Choose a blood bank.";
  if (!BLOOD_GROUPS.includes(out.bloodGroup)) errors.bloodGroup = "Choose a blood group.";
  if (![...COMPONENTS, ANY_COMPONENT].includes(out.component)) errors.component = "Choose what is needed, or Not sure.";
  if (!Number.isInteger(out.units) || out.units < 1 || out.units > MAX_REQUEST_UNITS) errors.units = `Choose between 1 and ${MAX_REQUEST_UNITS} bags.`;
  if (!URGENCIES.includes(out.urgency)) errors.urgency = "Choose when the blood is needed.";
  if (out.urgency === "planned") {
    const today = v.pktToday(now);
    out.neededOn = v.parseDay(body.neededOn) || "";
    if (!out.neededOn || out.neededOn < today || out.neededOn > v.pktToday(now + 30 * DAY)) errors.neededOn = "Choose a date in the next 30 days.";
  }
  Object.assign(out, contactOf(body, errors));
  if (body.consent !== true) errors.consent = "Please agree to share these details with the blood bank.";
  if (Object.keys(errors).length) throw invalid(errors);
  return out;
}

/** When staff are told again about an urgent request, or null when it closes before that. */
const askAgainAt = (r, now, dueAt = r.dueAt) => {
  const at = now + r.limits.urgentAlertMinutes * MINUTE;
  return r.urgency === "urgent" && at < +dueAt ? new Date(at) : null;
};
/** When the person is reminded to collect: before the deadline, or half way through a short hold. */
const remindAt = (r, until, now) => new Date(+until - Math.min((r.limits.reminderMinutes || 60) * MINUTE, (+until - now) / 2));

/** The time to answer. A planned request also ends with the day the blood was needed. */
function answerBy(limits, { urgency, neededOn }, now) {
  if (urgency === "urgent") return new Date(now + limits.urgentCloseMinutes * MINUTE);
  const dayEnds = Date.parse(`${neededOn}T00:00:00Z`) + DAY - PKT_MS;
  return new Date(Math.max(Math.min(now + limits.plannedCloseMinutes * MINUTE, dayEnds), now + limits.urgentAlertMinutes * MINUTE));
}

async function create(user, body = {}, { key, now = Date.now() } = {}) {
  await ready();
  const data = validateRequest(body, now);
  const { org } = await requireServing(body.branchId, now);
  if (await Membership.exists({ organizationId: org._id, userId: user._id, status: "active" })) {
    throw new ApplicationError(409, "OWN_ORGANIZATION", "You work for this blood bank, so you can't send it a request.");
  }
  const owner = await Membership.findOne({ organizationId: org._id, role: "owner", status: "active" }).select("userId").lean();
  if (owner && (await isBlockedBetween(user._id, owner.userId))) throw new ApplicationError(403, "BLOCKED", "This blood bank isn't available to you.");
  // Requests whose time ran out shouldn't count against the limit.
  await closeDueWhere({ userId: user._id }, { now });
  const limits = await settings.forBranch(org._id, body.branchId);

  const { r, replayed } = await perform({ user, key, now, action: "create", input: { branchId: body.branchId, ...data } }, async (session) => {
    const { org: bank, branch } = await requireServing(body.branchId, now, session);
    await Requester.updateOne({ _id: user._id }, { $inc: { sent: 1 } }, { session, upsert: true });
    const open = await Request.find({ userId: user._id, open: true }).select("branchId bloodGroup component number").session(session).lean();
    if (open.some((x) => String(x.branchId) === String(branch._id) && x.bloodGroup === data.bloodGroup && x.component === data.component)) {
      throw new ApplicationError(409, "DUPLICATE", "You already have an open request for this blood at this blood bank.");
    }
    if (open.length >= limits.openPerPerson) throw new ApplicationError(409, "TOO_MANY_OPEN", `You already have ${open.length} open requests. Cancel one you no longer need first.`);
    const at = new Date(now);
    const dueAt = answerBy(limits, data, now);
    const [doc] = await Request.create(
      [{
        ...data, number: newNumber(), userId: user._id, organizationId: bank._id, branchId: branch._id, bankName: bank.tradingName || bank.legalName, branchName: branch.name,
        consentAt: at, status: "sent", open: true, priority: data.urgency === "urgent" ? 0 : 1, dueAt, nextAlertAt: askAgainAt({ ...data, limits }, now, dueAt), limits,
        history: [{ type: "sent", status: "sent", at, by: "requester", byId: user._id }],
      }],
      { session },
    );
    await alerts.queue(session, "sent", null, doc, now);
    return { request: doc };
  });
  if (!replayed) await log(r, "blood_request_received", null, { urgency: r.urgency });
  return { request: requesterView(r, await Branch.findById(r.branchId).lean()), replayed };
}

async function mine(user, { show = "all", page = 1, now = Date.now() } = {}) {
  await ready();
  await closeDueWhere({ userId: user._id }, { now });
  const p = Math.min(1000, Math.max(1, Math.floor(Number(page)) || 1));
  const filter = { userId: user._id, ...(show === "open" ? { open: true } : show === "closed" ? { open: false } : {}) };
  const rows = await Request.find(filter).sort({ createdAt: -1, _id: -1 }).skip((p - 1) * PAGE).limit(PAGE + 1).lean();
  const branches = await Branch.find({ _id: { $in: rows.map((r) => r.branchId) } }).lean();
  return {
    items: rows.slice(0, PAGE).map((r) => requesterView(r, branches.find((b) => String(b._id) === String(r.branchId)))),
    page: p, hasMore: rows.length > PAGE,
  };
}

async function getMine(user, id, { now = Date.now() } = {}) {
  await ready();
  if (!isId(id)) throw notFound();
  await closeDueWhere({ _id: id, userId: user._id }, { now });
  const r = await Request.findOne({ _id: id, userId: user._id }).lean();
  if (!r) throw notFound();
  return { request: requesterView(r, await Branch.findById(r.branchId).lean()) };
}

/** A step taken by the person who asked. */
async function own(user, id, name, input, { key, now, from, activityType = "" }, work) {
  await ready();
  if (!isId(id) || !(await Request.exists({ _id: id, userId: user._id }))) throw notFound();
  const { r, replayed } = await perform({ user, key, now, action: name, input, requestId: String(id) }, async (session) => {
    const req = await take(session, { _id: id, userId: user._id }, from, now);
    return { request: await work(session, req) };
  });
  if (!replayed && activityType) await log(r, activityType, null);
  return { request: requesterView(r, await Branch.findById(r.branchId).lean()), replayed };
}

/** Possible at any time until it is closed. Held bags go back to stock in the same step. */
function cancel(user, id, body = {}, { key, now = Date.now() } = {}) {
  return own(user, id, "cancel", {}, { key, now, from: [...WAITING, ...RESERVED], activityType: "blood_request_cancelled" }, async (session, r) => {
    if (RESERVED.includes(r.status)) await holds.release(session, { requestId: r._id, organizationId: r.organizationId, reason: "cancelled_by_requester", actor: null, now });
    return save(session, r, "cancelled", { status: "cancelled", set: closing(now, "cancelled_by_requester"), by: "requester", user, now });
  });
}

/** Answers the bank's question. The bank's time to answer goes on from where it stopped. */
function answer(user, id, body = {}, { key, now = Date.now() } = {}) {
  const words = text(body.answer, 500);
  if (!words) throw invalid({ answer: "Write your answer." });
  return own(user, id, "answer", { words }, { key, now, from: ["needs_info"], activityType: "blood_request_answered" }, async (session, r) => {
    const questions = r.questions.map((q, i) => (i === r.questions.length - 1 ? { ...q, answer: words, answeredAt: new Date(now) } : q));
    // At least one alert period, so staff can still read an answer that came late.
    const left = Math.max(r.answerMsLeft || 0, r.limits.urgentAlertMinutes * MINUTE);
    return save(session, r, "answered", { status: "checking", set: { questions, answerMsLeft: null, dueAt: new Date(now + left), nextAlertAt: askAgainAt(r, now, now + left) }, by: "requester", user, now });
  });
}

function editContact(user, id, body = {}, { key, now = Date.now() } = {}) {
  const errors = {};
  const contact = contactOf(body, errors);
  if (Object.keys(errors).length) throw invalid(errors);
  return own(user, id, "contact", contact, { key, now, from: [...WAITING, ...RESERVED] }, (session, r) => save(session, r, "contact_changed", { set: contact, by: "requester", user, now }));
}

// ---- staff --------------------------------------------------------------------------------

/** What this member may do: at the request's branch, or at any of theirs without one. */
const abilities = ({ membership, org }, branch = null) => {
  const canManage = members.can(membership, "reservations.manage", { branchId: branch && branch._id });
  return { canManage, canAct: canManage && org.status === "verified" && !collectionsStopped(org, branch), canFinish: canManage && !collectionsStopped(org, branch) };
};
const abilitiesAt = async (ctx, r) => abilities(ctx, await Branch.findById(r.branchId).select("pauses").lean());

async function staffAccess(user, orgId, id, permission) {
  await ready();
  const { org } = await members.requireOrgPermission(user._id, orgId, permission);
  const r = isId(id) ? await Request.findOne({ _id: id, organizationId: org._id }).select("branchId").lean() : null;
  if (!r) throw notFound();
  return members.requireOrgPermission(user._id, orgId, permission, { branchId: r.branchId });
}

const TABS = { waiting: ["sent", "checking"], needs_info: ["needs_info"], held: ["held"], ready: ["ready"], closed: CLOSED };

async function list(user, orgId, { branchId = null, tab = "waiting", page = 1, now = Date.now() } = {}) {
  await ready();
  if (branchId && !isId(branchId)) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  const ctx = await members.requireOrgPermission(user._id, orgId, "reservations.view", { branchId });
  const own = ctx.membership.branchIds || [];
  const scope = { organizationId: ctx.org._id };
  if (branchId) scope.branchId = new mongoose.Types.ObjectId(String(branchId));
  else if (own.length) scope.branchId = { $in: own };
  await closeDueWhere(scope, { now });
  const statuses = TABS[tab] || TABS.waiting;
  const p = Math.min(1000, Math.max(1, Math.floor(Number(page)) || 1));
  const sort = statuses === TABS.closed ? { closedAt: -1, _id: -1 } : RESERVED.includes(statuses[0]) ? { dueAt: 1, _id: 1 } : { priority: 1, neededOn: 1, createdAt: 1, _id: 1 };
  const today = new Date(`${v.pktToday(now)}T00:00:00+05:00`);
  const [rows, counts, closedToday] = await Promise.all([
    Request.find({ ...scope, status: { $in: statuses } }).sort(sort).skip((p - 1) * PAGE).limit(PAGE + 1).lean(),
    Request.aggregate([{ $match: { ...scope, open: true } }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
    Request.aggregate([{ $match: { ...scope, open: false, closedAt: { $gte: today }, status: { $in: ["collected", "not_provided"] } } }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
  ]);
  const can = abilities(ctx);
  const branches = await Branch.find({ _id: { $in: rows.map((r) => r.branchId) } }).select("pauses").lean();
  const at = (r) => abilities(ctx, branches.find((b) => String(b._id) === String(r.branchId)));
  const n = (s) => (counts.find((c) => c._id === s) || {}).n || 0;
  const done = (s) => (closedToday.find((c) => c._id === s) || {}).n || 0;
  return {
    items: rows.slice(0, PAGE).map((r) => staffView(r, { ...at(r), now })),
    page: p, hasMore: rows.length > PAGE, ...can,
    counts: { waiting: n("sent") + n("checking"), needs_info: n("needs_info"), held: n("held"), ready: n("ready") },
    today: { collected: done("collected"), declined: done("not_provided") },
    declineReasons: DECLINE_REASONS,
  };
}

const bagView = (u, batch) => ({ id: String(u._id), number: u.number, bagNumber: u.bagNumber, component: u.component, expiresAt: u.expiresAt, batchId: String(u.batchId), reference: (batch && batch.reference) || "" });
async function bagViews(units) {
  const batches = await Batch.find({ _id: { $in: units.map((u) => u.batchId) } }).select("reference").lean();
  return units.map((u) => bagView(u, batches.find((b) => String(b._id) === String(u.batchId))));
}

async function get(user, orgId, id, { now = Date.now() } = {}) {
  const ctx = await staffAccess(user, orgId, id, "reservations.view");
  await closeDueWhere({ _id: id }, { now });
  const r = await Request.findById(id).lean();
  const bags = RESERVED.includes(r.status) ? await bagViews(await Unit.find({ holdId: r.holdId, state: "held" }).sort({ expiresAt: 1, _id: 1 }).lean()) : [];
  return { request: staffView(r, { ...(await abilitiesAt(ctx, r)), now }), bags, holdMinutes: r.limits.holdMinutes, maxHoldMinutes: r.limits.maxHoldMinutes, declineReasons: DECLINE_REASONS };
}

/** Bags that could be held for this request, earliest expiry first. */
async function bagsFor(user, orgId, id, { component, minutes, now = Date.now() } = {}) {
  await staffAccess(user, orgId, id, "reservations.manage");
  const r = await Request.findById(id).lean();
  if (!r.open) return { bags: [], more: false };
  const fixed = r.heldComponent || (r.component === ANY_COMPONENT ? "" : r.component);
  const only = fixed || (COMPONENTS.includes(component) ? component : "");
  const m = Number.isInteger(Number(minutes)) && Number(minutes) > 0 ? Number(minutes) : r.limits.holdMinutes;
  const after = RESERVED.includes(r.status) ? +r.dueAt : now + (m + r.limits.graceMinutes) * MINUTE;
  const rows = await Unit.find({ branchId: r.branchId, state: "free", bloodGroup: r.bloodGroup, ...(only ? { component: only } : {}), expiresAt: { $gt: new Date(after) } })
    .sort({ expiresAt: 1, _id: 1 }).limit(101).lean();
  return { bags: await bagViews(rows.slice(0, 100)), more: rows.length > 100 };
}

/** A step taken by staff. Finishing steps stay possible while the bank may not serve. */
async function staff(user, orgId, id, name, input, { key, now, from, activityType }, work) {
  const finishing = FINISHING.includes(name);
  const ctx = await staffAccess(user, orgId, id, finishing ? "reservations.finish" : "reservations.manage");
  const { r, replayed } = await perform({ user, key, now, action: name, input, requestId: String(id) }, async (session) => {
    const req = await take(session, { _id: id, organizationId: ctx.org._id }, from, now);
    if (finishing && name !== "decline") {
      const [org, branch] = [await Organization.findById(req.organizationId).session(session).lean(), await Branch.findById(req.branchId).session(session).lean()];
      if (collectionsStopped(org, branch)) throw new ApplicationError(423, "COLLECTIONS_STOPPED", "The platform has stopped collections here. This blood can't be handed over.");
    }
    return { request: await work(session, req) };
  });
  if (!replayed && activityType) await log(r, activityType, user, r.heldUnits ? { heldUnits: r.heldUnits } : {});
  return { request: staffView(r, { ...(await abilitiesAt(ctx, r)), now }), replayed };
}

/** Someone at the bank is looking at it. It promises nothing. */
function open(user, orgId, id, body = {}, { key, now = Date.now() } = {}) {
  return staff(user, orgId, id, "open", {}, { key, now, from: ["sent", "checking"], activityType: "" }, (session, r) =>
    r.status === "checking" ? r : save(session, r, "opened", { status: "checking", set: { openedAt: r.openedAt || new Date(now) }, by: "staff", user, now }));
}

/** Asks the person one question. The bank's time to answer stops until they reply. */
function ask(user, orgId, id, body = {}, { key, now = Date.now() } = {}) {
  const words = text(body.question, 300);
  if (words.length < 5) throw invalid({ question: "Write what you need to know." });
  return staff(user, orgId, id, "ask", { words }, { key, now, from: WAITING, activityType: "blood_request_question" }, (session, r) => {
    const question = { text: words, askedAt: new Date(now), askedBy: String(user.name || "").slice(0, 120), answer: "", answeredAt: null };
    const set = { openedAt: r.openedAt || new Date(now), nextAlertAt: null };
    if (r.status === "needs_info") {
      // Rewording a question that is still open doesn't give anyone more time.
      set.questions = [...r.questions.slice(0, -1), question];
    } else {
      if (r.questions.length >= MAX_QUESTIONS) throw new ApplicationError(409, "TOO_MANY_QUESTIONS", "Please call the person instead of asking again.");
      const close = r.urgency === "urgent" ? r.limits.urgentCloseMinutes : r.limits.plannedCloseMinutes;
      Object.assign(set, { questions: [...r.questions, question], answerMsLeft: +r.dueAt - now, dueAt: new Date(now + close * MINUTE) });
    }
    return save(session, r, "asked", { status: "needs_info", set, by: "staff", user, now });
  });
}

function minutesOf(body, fallback, longest) {
  const m = body.minutes === undefined || body.minutes === null ? fallback : body.minutes;
  if (!Number.isInteger(m) || m < SHORTEST_HOLD || m > longest) throw invalid({ minutes: `Choose between ${SHORTEST_HOLD} minutes and ${Math.floor(longest / 60)} hours.` });
  return m;
}
const bagIds = (x) => (Array.isArray(x) ? [...new Set(x.map(String))].sort() : []);

/** Sets bags aside. From here on it is a reservation, with a deadline and a code. */
function hold(user, orgId, id, body = {}, { key, now = Date.now() } = {}) {
  const input = { units: body.units, unitIds: bagIds(body.unitIds), component: body.component, minutes: body.minutes };
  return staff(user, orgId, id, "hold", input, { key, now, from: WAITING, activityType: "blood_request_held" }, async (session, r) => {
    await requireServing(r.branchId, now, session);
    const component = r.component === ANY_COMPONENT ? String(body.component || "") : r.component;
    if (!COMPONENTS.includes(component)) throw invalid({ component: "Choose the component you are holding." });
    const units = input.unitIds.length || (body.units === undefined ? r.units : body.units);
    if (!Number.isInteger(units) || units < 1) throw invalid({ units: "Enter a whole number of bags." });
    if (units > r.units) throw invalid({ units: `Only ${r.units} bag(s) were asked for.` });
    const until = now + minutesOf(body, r.limits.holdMinutes, r.limits.maxHoldMinutes) * MINUTE;
    const h = await holds.hold(session, {
      requestId: r._id, organizationId: r.organizationId, branchId: r.branchId, bloodGroup: r.bloodGroup, component, units, unitIds: input.unitIds,
      until, closesAt: until + r.limits.graceMinutes * MINUTE, actor: user, now,
    });
    const set = { holdId: h.id, heldComponent: component, heldUnits: h.units, heldAt: new Date(now), holdUntil: h.until, dueAt: h.closesAt, code: newCode(), answerMsLeft: null, nextAlertAt: remindAt(r, h.until, now), openedAt: r.openedAt || new Date(now) };
    return save(session, r, "held", { status: "held", set, by: "staff", user, now, units: h.units });
  });
}

/** The bank finished its own checks. */
function markReady(user, orgId, id, body = {}, { key, now = Date.now() } = {}) {
  return staff(user, orgId, id, "ready", {}, { key, now, from: ["held"], activityType: "blood_request_ready" }, (session, r) => save(session, r, "ready", { status: "ready", by: "staff", user, now }));
}

/** Swaps, adds or takes out bags. A bag that comes in still has to be checked: back to Held. */
function change(user, orgId, id, body = {}, { key, now = Date.now() } = {}) {
  const input = {
    removeUnitIds: bagIds(body.removeUnitIds), addUnitIds: bagIds(body.addUnitIds), addUnits: body.addUnits === undefined ? 0 : body.addUnits,
    removeTo: body.removeTo === undefined ? "free" : String(body.removeTo), reason: text(body.reason, 60), note: text(body.note, 300),
  };
  return staff(user, orgId, id, "change", input, { key, now, from: RESERVED, activityType: "blood_request_bags_changed" }, async (session, r) => {
    // Taking a bag out is always possible. Putting one in is a new promise.
    if (input.addUnitIds.length || input.addUnits) await requireServing(r.branchId, now, session);
    const h = await holds.change(session, { requestId: r._id, organizationId: r.organizationId, ...input, actor: user, now });
    if (h.units > r.units) throw invalid({ addUnits: `Only ${r.units} bag(s) were asked for.` });
    return save(session, r, "bags_changed", { status: h.added ? "held" : r.status, set: { heldUnits: h.units }, by: "staff", user, now, reason: input.reason, note: input.note, units: h.units });
  });
}

/** Moves the deadline to `minutes` from now, never past the longest hold since it began. */
function extend(user, orgId, id, body = {}, { key, now = Date.now() } = {}) {
  return staff(user, orgId, id, "extend", { minutes: body.minutes }, { key, now, from: RESERVED, activityType: "blood_request_extended" }, async (session, r) => {
    const latest = +r.heldAt + r.limits.maxHoldMinutes * MINUTE;
    const until = now + minutesOf(body, null, r.limits.maxHoldMinutes) * MINUTE;
    if (until <= +r.holdUntil) throw invalid({ minutes: "Choose a later time than the current deadline." });
    if (until > latest) throw new ApplicationError(409, "HOLD_TOO_LONG", "That is longer than this bank may hold blood for one request.");
    const h = await holds.extend(session, { requestId: r._id, organizationId: r.organizationId, until, closesAt: until + r.limits.graceMinutes * MINUTE, actor: user, now });
    return save(session, r, "extended", { set: { holdUntil: h.until, dueAt: h.closesAt, nextAlertAt: remindAt(r, h.until, now) }, by: "staff", user, now });
  });
}

/**
 * Hands the blood over. The code shows it is the right person; without it staff write how
 * they checked, and that stays in the history.
 */
function handover(user, orgId, id, body = {}, { key, now = Date.now() } = {}) {
  const input = { code: text(body.code, 10), checkedHow: text(body.checkedHow, 300), unitIds: body.unitIds === undefined ? null : bagIds(body.unitIds), notGivenReason: text(body.notGivenReason, 100) };
  if (!input.code && input.checkedHow.length < 5) throw invalid({ code: "Enter the 4-digit code, or write how you checked the person." });
  return staff(user, orgId, id, "handover", input, { key, now, from: ["ready"], activityType: "blood_request_collected" }, async (session, r) => {
    if (input.code && input.code !== r.code) throw new ApplicationError(400, "WRONG_CODE", "This code doesn't match. Check it with the person.", { code: "Doesn't match." });
    const h = await holds.issue(session, { requestId: r._id, organizationId: r.organizationId, unitIds: input.unitIds, notGivenReason: input.notGivenReason, actor: user, now });
    return save(session, r, "collected", {
      status: "collected", set: { ...closing(now, ""), collectedUnits: h.issuedUnits, collectedBy: input.code ? "code" : "other" },
      by: "staff", user, now, reason: input.notGivenReason, note: input.code ? "" : input.checkedHow, units: h.issuedUnits,
    });
  });
}

/** The bank can't provide the blood, before or after holding it. Always with a reason. */
function decline(user, orgId, id, body = {}, { key, now = Date.now() } = {}) {
  const reason = String(body.reason || "");
  const note = text(body.note, 300);
  if (!DECLINE_REASONS.includes(reason)) throw invalid({ reason: "Choose a reason." });
  if (reason === "other" && !note) throw invalid({ note: "Write the reason for the person who asked." });
  return staff(user, orgId, id, "decline", { reason, note }, { key, now, from: [...WAITING, ...RESERVED], activityType: "blood_request_declined" }, async (session, r) => {
    if (RESERVED.includes(r.status)) await holds.release(session, { requestId: r._id, organizationId: r.organizationId, reason, actor: user, now });
    return save(session, r, "declined", { status: "not_provided", set: closing(now, reason, note), by: "staff", user, now, reason, note });
  });
}

// ---- closing by itself --------------------------------------------------------------------

/** Closes one request whose time ran out, once, however many servers try. */
async function closeDue(id, now = Date.now()) {
  const done = await run(async (session) => {
    const r = await Request.findOne({ _id: id, open: true, dueAt: { $lte: new Date(now) } }).session(session).lean();
    if (!r) return null;
    if (RESERVED.includes(r.status)) {
      await holds.release(session, { requestId: r._id, organizationId: r.organizationId, reason: "not_collected", actor: null, now });
      return save(session, r, "not_collected", { status: "not_collected", set: closing(now, "not_collected"), by: "system", now });
    }
    const reason = r.status === "needs_info" ? "no_reply_to_bank" : "bank_did_not_answer";
    return save(session, r, "not_answered", { status: "not_answered", set: closing(now, reason), by: "system", now, reason });
  });
  if (done) alerts.flush(done._id, now);
  if (done) await log(done, done.status === "not_collected" ? "blood_request_not_collected" : "blood_request_not_answered", null);
  return done;
}

async function forEachOne(ids, close) {
  let closed = 0;
  for (const id of ids) {
    try {
      if (await close(id)) closed += 1;
    } catch (err) {
      // One that fails must not hold up the others. It is tried again next minute.
      console.error(`[blood-bank] request ${id} could not be updated by the job:`, err.message);
    }
  }
  return closed;
}

/** Closes what is overdue, optionally only for one person or branch. */
async function closeDueWhere(filter = {}, { now = Date.now(), limit = 200 } = {}) {
  const due = await Request.find({ ...filter, open: true, dueAt: { $lte: new Date(now) } }).sort({ dueAt: 1 }).limit(limit).select("_id").lean();
  return forEachOne(due.map((r) => r._id), (id) => closeDue(id, now));
}

/**
 * Closes requests nobody can answer any more. Bags already held stay for collection, unless
 * `held` says that must stop too: then they go back to stock in the same step.
 */
async function closeWaitingWhere(filter, reason, { now = Date.now(), held = false } = {}) {
  const status = { $in: held ? [...WAITING, ...RESERVED] : WAITING };
  const rows = await Request.find({ ...filter, status }).select("_id").lean();
  return forEachOne(rows.map((r) => r._id), async (id) => {
    const done = await run(async (session) => {
      const r = await Request.findOne({ _id: id, status }).session(session).lean();
      if (r && RESERVED.includes(r.status)) await holds.release(session, { requestId: r._id, organizationId: r.organizationId, reason, actor: null, now });
      return r && save(session, r, "bank_closed", { status: "not_provided", set: closing(now, reason), by: "system", now, reason });
    });
    if (done) alerts.flush(done._id, now);
    if (done) await log(done, "blood_request_bank_unavailable", null);
    return done;
  });
}

// Called by the shared organization code (services/organizations/typeHooks.js).
const closeWaiting = (organizationId, reason, options) => closeWaitingWhere({ organizationId }, "bank_unavailable", options);
const closeForBranch = (branchId, reason, options) => closeWaitingWhere({ branchId }, "bank_unavailable", options);

/** The person's account is being deleted: their open requests end and held bags go back. */
async function closeForPerson(userId, { now = Date.now() } = {}) {
  const rows = await Request.find({ userId, open: true }).select("_id").lean();
  return forEachOne(rows.map((r) => r._id), async (id) => {
    const done = await run(async (session) => {
      const r = await Request.findOne({ _id: id, open: true }).session(session).lean();
      if (!r) return null;
      if (RESERVED.includes(r.status)) await holds.release(session, { requestId: r._id, organizationId: r.organizationId, reason: "account_closed", actor: null, now });
      return save(session, r, "cancelled", { status: "cancelled", set: closing(now, "account_closed"), by: "system", now });
    });
    if (done) alerts.flush(done._id, now);
    if (done) await log(done, "blood_request_cancelled", null);
    return done;
  });
}

/** Before a branch closes: held blood must be handed over or let go, and stock dealt with. */
async function requireBranchEmpty(branchId, { now = Date.now() } = {}) {
  await closeDueWhere({ branchId }, { now });
  const reserved = await Request.countDocuments({ branchId, status: { $in: RESERVED } });
  if (reserved) throw new ApplicationError(409, "BLOOD_STILL_HELD", `Blood is still held for ${reserved} request(s) here. Hand it over or close those requests first.`);
  if (await Unit.exists({ branchId, state: { $in: ["testing", "free", "held"] }, expiresAt: { $gt: new Date(now) } })) {
    throw new ApplicationError(409, "STOCK_LEFT", "This branch still has blood in stock. Move it to another branch or discard it first.");
  }
}

/** Tells staff again about an urgent request nobody answered, and reminds people to collect. */
async function remindDue({ now = Date.now(), limit = 500 } = {}) {
  const due = { open: true, nextAlertAt: { $lte: new Date(now) } };
  const rows = await Request.find(due).sort({ nextAlertAt: 1 }).limit(limit).select("_id").lean();
  return forEachOne(rows.map((r) => r._id), async (id) => {
    const done = await run(async (session) => {
      const r = await Request.findOne({ _id: id, ...due }).session(session).lean();
      if (!r) return null;
      const waiting = WAITING.includes(r.status);
      const list = !waiting
        ? [{ side: "requester", event: "collect_soon" }]
        // The person is told once that nobody has answered, early enough to try elsewhere.
        : [{ side: "staff", event: "still_waiting" }, ...(r.reminded ? [] : [{ side: "requester", event: "try_others" }])];
      await alerts.add(session, r._id, list, now);
      return Request.findOneAndUpdate({ _id: r._id }, { $set: { reminded: r.reminded || waiting, nextAlertAt: waiting ? askAgainAt(r, now) : null } }, { new: true, session }).lean();
    });
    if (done) alerts.flush(done._id, now);
    return done;
  });
}

/** Every minute: overdue requests, and requests at a branch that may no longer serve. */
async function runDue({ now = Date.now() } = {}) {
  let closed = await closeDueWhere({}, { now, limit: 1000 });
  for (const branchId of await Request.distinct("branchId", { open: true })) {
    const branch = await Branch.findById(branchId).lean();
    const org = branch && (await Organization.findById(branch.organizationId).lean());
    if (!(await mayServe(org, branch, now))) closed += await closeWaitingWhere({ branchId }, "bank_unavailable", { now, held: collectionsStopped(org, branch) });
  }
  return closed;
}

module.exports = {
  DECLINE_REASONS,
  create, mine, getMine, cancel, answer, editContact,
  list, get, bagsFor, open, ask, hold, markReady, change, extend, handover, decline,
  closeWaiting, closeForBranch, closeForPerson, requireBranchEmpty, runDue, remindDue,
};
