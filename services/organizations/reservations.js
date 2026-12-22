// Blood reservations at verified blood banks (F8): a seeker asks a branch to hold units
// of a blood group; the branch's staff confirm with a hold time, decline with a reason,
// hand the blood over (optionally taking the units from the branch inventory, earliest
// expiry first) or mark a no-show. Unanswered and uncollected reservations expire.
// Every change is atomic on the current status and is kept in the reservation's history.
const mongoose = require("mongoose");
const Reservation = require("../../models/reservationModel");
const BloodBank = require("../../models/bankModel");
const Membership = require("../../models/organizationMembershipModel");
const userModel = require("../../models/userMode");
const Lot = require("../../models/inventoryLotModel");
const members = require("./members");
const activity = require("./activity");
const v = require("./validation");
const { ApplicationError } = require("./applications");
const { isPublicBloodBank } = require("./listing");

const GROUPS = ["O+", "O-", "A+", "A-", "B+", "B-", "AB+", "AB-"];
const DECLINE_REASONS = ["no_stock", "not_reachable", "needs_doctor_request", "outside_hours", "other"];
const LIMITS = Object.freeze({
  openPerUser: 5,
  pendingExpiryHours: 24,
  holdHoursDefault: 24,
  holdHoursMax: 72,
  noShowGraceHours: 2,
});
const HOUR = 3600 * 1000;
const isId = (x) => mongoose.isValidObjectId(x);
const nameOf = (u) => String((u && u.name) || "Someone");
const notifyUser = (n) => require("../../controllers/notificationController").createNotification(n).catch(() => {});

let notifier = null;
/** Tests capture notifications here instead of sending them. */
function setNotifier(fn) {
  notifier = fn;
}
async function notify(n) {
  if (notifier) return notifier(n);
  return notifyUser(n);
}

/** Members who see reservations at this branch. */
async function notifyBranchStaff(r, { title, message, exceptUserId = null }) {
  if (!r.organizationId) return;
  const ms = await Membership.find({ organizationId: r.organizationId, status: "active" }).select("userId role branchIds").lean();
  for (const m of ms) {
    if (!members.roleCan(m.role, "reservations.view") || !members.coversBranch(m, r.branchId)) continue;
    if (exceptUserId && String(m.userId) === String(exceptUserId)) continue;
    await notify({
      userId: m.userId,
      title,
      message,
      link: `/organization/reservations/${r.organizationId}?id=${r._id}`,
      category: "requests",
      data: { organizationId: String(r.organizationId), reservationId: String(r._id) },
      critical: true,
    });
  }
}

const seekerLink = "/(tabs)/requests";

// ---- views -------------------------------------------------------------------------------

function staffView(r, { canManage }) {
  return {
    id: String(r._id),
    branchId: r.branchId ? String(r.branchId) : null,
    bankName: r.bankName,
    bloodGroup: r.bloodGroup,
    units: r.units,
    requesterName: r.requesterName,
    // Only staff who answer reservations see the phone number.
    requesterPhone: canManage ? r.requesterPhone : "",
    neededBy: r.neededBy || "",
    note: r.note || "",
    status: r.status,
    holdUntil: r.holdUntil,
    declineReason: r.declineReason || "",
    staffNote: r.staffNote || "",
    closedReason: r.closedReason || "",
    issuedUnits: (r.issued || []).reduce((a, x) => a + x.units, 0),
    history: (r.history || []).map((h) => ({ status: h.status, at: h.at, by: h.by, byName: h.by === "staff" ? h.byName : "", note: h.note })),
    revision: r.revision || 0,
    createdAt: r.createdAt,
    respondedAt: r.respondedAt,
  };
}

/** What the seeker sees: the branch's contact details once it confirmed. */
function seekerView(r, bank) {
  const confirmed = r.status === "confirmed" || r.status === "fulfilled";
  return {
    _id: String(r._id),
    id: String(r._id),
    bankId: String(r.bankId),
    bankName: r.bankName,
    bloodGroup: r.bloodGroup,
    units: r.units,
    neededBy: r.neededBy || "",
    note: r.note || "",
    status: r.status,
    holdUntil: r.holdUntil,
    declineReason: r.declineReason || "",
    staffNote: r.status === "confirmed" || r.status === "declined" ? r.staffNote || "" : "",
    closedReason: r.closedReason || "",
    createdAt: r.createdAt,
    respondedAt: r.respondedAt,
    bank:
      bank && confirmed
        ? { phone: bank.phone || "", address: (bank.addressDetails && bank.addressDetails.fullAddress) || bank.address || "", location: bank.location || null }
        : null,
    canCancel: Reservation.OPEN_STATUSES.includes(r.status),
  };
}

// ---- seeker -------------------------------------------------------------------------------

async function create(user, body = {}, { now = Date.now() } = {}) {
  const errors = {};
  const bankId = String(body.bankId || "");
  if (!isId(bankId)) errors.bankId = "Choose a blood bank.";
  if (!GROUPS.includes(body.bloodGroup)) errors.bloodGroup = "Choose a valid blood group.";
  const units = Number(body.units === undefined ? 1 : body.units);
  if (!Number.isInteger(units) || units < 1 || units > 20) errors.units = "Choose between 1 and 20 units.";
  let neededBy = "";
  if (body.neededBy) {
    neededBy = v.parseDay(body.neededBy) || "";
    const today = v.pktToday(now);
    const max = new Date(Date.parse(`${today}T00:00:00Z`) + 30 * 24 * HOUR).toISOString().slice(0, 10);
    if (!neededBy || neededBy < today || neededBy > max) errors.neededBy = "Choose a date in the next 30 days.";
  }
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 300) : "";
  if (Object.keys(errors).length) throw new ApplicationError(400, "INVALID", Object.values(errors)[0], errors);

  const bank = await BloodBank.findById(bankId).lean();
  if (!bank) throw new ApplicationError(404, "NOT_FOUND", "Blood bank not found.");
  // Only a blood bank that passed the review, and isn't suspended, takes reservations.
  if (!isPublicBloodBank(bank)) throw new ApplicationError(403, "BANK_NOT_VERIFIED", "This blood bank isn't taking reservations right now.");
  if (bank.organizationId) {
    const staff = await Membership.exists({ organizationId: bank.organizationId, userId: user._id, status: "active" });
    if (staff) throw new ApplicationError(400, "OWN_ORGANIZATION", "You work for this blood bank, so you can't reserve from it.");
  } else if (String(bank.user) === String(user._id)) {
    throw new ApplicationError(400, "OWN_ORGANIZATION", "You can't reserve from your own listing.");
  }
  const { isBlockedBetween } = require("../../utils/blocks");
  if (await isBlockedBetween(user._id, bank.user)) throw new ApplicationError(403, "BLOCKED", "This blood bank isn't available to you.");

  const open = await Reservation.countDocuments({ userId: user._id, status: { $in: Reservation.OPEN_STATUSES } });
  if (open >= LIMITS.openPerUser) throw new ApplicationError(429, "TOO_MANY_OPEN", `You already have ${open} open reservations. Cancel one you no longer need first.`);
  const dup = await Reservation.exists({ userId: user._id, bankId, bloodGroup: body.bloodGroup, status: { $in: Reservation.OPEN_STATUSES } });
  if (dup) throw new ApplicationError(409, "DUPLICATE", "You already have an open reservation for this blood group at this blood bank.");

  const me = await userModel.findById(user._id).select("name phone").lean();
  const r = await Reservation.create({
    userId: user._id,
    bankId,
    organizationId: bank.organizationId || null,
    branchId: bank.branchId || null,
    bankName: bank.name,
    bloodGroup: body.bloodGroup,
    units,
    neededBy,
    note,
    requesterName: (me && me.name) || "",
    requesterPhone: (me && me.phone) || "",
    history: [{ status: "pending", at: new Date(now), by: "seeker" }],
  });
  const msg = `${(me && me.name) || "Someone"} asked to reserve ${units} unit(s) of ${r.bloodGroup} at ${bank.name}.`;
  if (bank.organizationId) {
    await notifyBranchStaff(r, { title: "New blood reservation", message: msg });
    await activity.record({ organizationId: bank.organizationId, branchId: bank.branchId, type: "reservation_received", actor: null, data: { reservationId: String(r._id), bloodGroup: r.bloodGroup, units } });
  } else {
    await notify({ userId: bank.user, title: "New blood reservation", message: msg, link: "/bank-reservations", category: "requests" });
  }
  return seekerView(r.toObject(), bank);
}

async function mine(user) {
  const rows = await Reservation.find({ userId: user._id }).sort({ createdAt: -1 }).limit(50).lean();
  const banks = await BloodBank.find({ _id: { $in: rows.map((r) => r.bankId) } }).select("phone address addressDetails location").lean();
  return rows.map((r) => seekerView(r, banks.find((b) => String(b._id) === String(r.bankId))));
}

async function cancelBySeeker(user, id, { now = Date.now() } = {}) {
  if (!isId(id)) throw new ApplicationError(404, "NOT_FOUND", "Reservation not found.");
  const r = await Reservation.findOneAndUpdate(
    { _id: id, userId: user._id, status: { $in: Reservation.OPEN_STATUSES } },
    { $set: { status: "cancelled", respondedAt: new Date(now) }, $push: { history: { status: "cancelled", at: new Date(now), by: "seeker" } }, $inc: { revision: 1 } },
    { new: false },
  ).lean();
  if (!r) throw new ApplicationError(404, "NOT_FOUND", "Reservation not found or already closed.");
  if (r.status === "confirmed") {
    await notifyBranchStaff(r, { title: "Reservation cancelled", message: `${r.requesterName || "The requester"} no longer needs the ${r.bloodGroup} you were holding. The units are free again.` });
  }
  if (r.organizationId) await activity.record({ organizationId: r.organizationId, branchId: r.branchId, type: "reservation_cancelled", actor: null, data: { reservationId: String(r._id), bloodGroup: r.bloodGroup, units: r.units } });
  return seekerView({ ...r, status: "cancelled" }, null);
}

// ---- staff ---------------------------------------------------------------------------------

async function access(user, orgId, permission, reservationId) {
  if (!isId(reservationId)) throw new ApplicationError(404, "NOT_FOUND", "Reservation not found.");
  const { org } = await members.requireOrgPermission(user._id, orgId, permission);
  const r = await Reservation.findOne({ _id: reservationId, organizationId: org._id }).lean();
  if (!r) throw new ApplicationError(404, "NOT_FOUND", "Reservation not found.");
  const ctx = await members.requireOrgPermission(user._id, orgId, permission, { branchId: r.branchId });
  return { ...ctx, r };
}

async function list(user, orgId, { branchId = null, status = "open", before = null, limit = 30 } = {}) {
  if (branchId && !isId(branchId)) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  const { membership, org } = await members.requireOrgPermission(user._id, orgId, "reservations.view", { branchId });
  const filter = { organizationId: org._id };
  if (branchId) filter.branchId = branchId;
  else if ((membership.branchIds || []).length) filter.branchId = { $in: membership.branchIds };
  if (status === "open") filter.status = { $in: Reservation.OPEN_STATUSES };
  else if (Reservation.STATUSES.includes(status)) filter.status = status;
  else if (status === "closed") filter.status = { $nin: Reservation.OPEN_STATUSES };
  if (before && isId(before)) {
    const last = await Reservation.findById(before).select("createdAt").lean();
    if (last) filter.$or = [{ createdAt: { $lt: last.createdAt } }, { createdAt: last.createdAt, _id: { $lt: last._id } }];
  }
  const n = Math.min(100, Math.max(1, Number(limit) || 30));
  // Open reservations: oldest waiting first, so nobody is forgotten. Closed: newest first.
  const sort = status === "open" ? { status: -1, createdAt: 1, _id: 1 } : { createdAt: -1, _id: -1 };
  const rows = await Reservation.find(filter).sort(sort).limit(n + 1).lean();
  const canManage = members.roleCan(membership.role, "reservations.manage") && org.status === "verified";
  const counts = await Reservation.aggregate([
    { $match: { organizationId: org._id, status: { $in: Reservation.OPEN_STATUSES }, ...(filter.branchId ? { branchId: filter.branchId } : {}) } },
    { $group: { _id: "$status", n: { $sum: 1 } } },
  ]);
  return {
    items: rows.slice(0, n).map((r) => staffView(r, { canManage })),
    hasMore: rows.length > n,
    canManage,
    counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
    limits: { holdHoursDefault: LIMITS.holdHoursDefault, holdHoursMax: LIMITS.holdHoursMax },
    declineReasons: DECLINE_REASONS,
  };
}

async function get(user, orgId, id) {
  const { r, membership, org } = await access(user, orgId, "reservations.view", id);
  const canManage = members.roleCan(membership.role, "reservations.manage") && org.status === "verified";
  return { reservation: staffView(r, { canManage }), canManage, available: await availableUnits(r.branchId, r.bloodGroup) };
}

/** Usable whole blood and red cell units of a group at a branch, or null if it doesn't count units. */
async function availableUnits(branchId, bloodGroup, { now = Date.now() } = {}) {
  if (!branchId) return null;
  const counts = await Lot.exists({ branchId });
  if (!counts) return null;
  const today = v.pktToday(now);
  const [row] = await Lot.aggregate([
    { $match: { branchId: new mongoose.Types.ObjectId(String(branchId)), bloodGroup, component: { $in: ["whole_blood", "red_cells"] }, status: "available", units: { $gt: 0 }, expiresOn: { $gt: today } } },
    { $group: { _id: null, units: { $sum: "$units" } } },
  ]);
  return row ? row.units : 0;
}

/** Moves a reservation from one status to the next, only if nobody else did first. */
async function transition(r, from, to, user, { set = {}, note = "", revision, now = Date.now() } = {}) {
  const filter = { _id: r._id, status: { $in: [].concat(from) } };
  if (revision !== undefined && revision !== null && revision !== "") filter.revision = Number(revision);
  const next = await Reservation.findOneAndUpdate(
    filter,
    {
      $set: { status: to, respondedAt: new Date(now), ...set },
      $push: { history: { status: to, at: new Date(now), by: user ? "staff" : "system", byName: user ? nameOf(user) : "", note } },
      $inc: { revision: 1 },
    },
    { new: true },
  ).lean();
  if (!next) {
    const fresh = await Reservation.findById(r._id).select("status").lean();
    throw new ApplicationError(409, "STALE", fresh && fresh.status !== r.status ? "Someone already answered this reservation." : "This reservation changed. Reload it.");
  }
  return next;
}

async function confirm(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  const { r, org } = await access(user, orgId, "reservations.manage", id);
  if (r.status !== "pending") throw new ApplicationError(409, "STALE", "This reservation was already answered.");
  const bank = await BloodBank.findById(r.bankId).lean();
  if (!bank || !isPublicBloodBank(bank)) throw new ApplicationError(409, "BANK_NOT_VERIFIED", "This branch isn't listed, so it can't confirm reservations.");
  const hours = body.holdHours === undefined ? LIMITS.holdHoursDefault : Number(body.holdHours);
  if (!Number.isInteger(hours) || hours < 1 || hours > LIMITS.holdHoursMax) {
    throw new ApplicationError(400, "INVALID", "Some details need fixing.", { holdHours: `Hold for 1 to ${LIMITS.holdHoursMax} hours.` });
  }
  const available = await availableUnits(r.branchId, r.bloodGroup, { now });
  if (available !== null && available < r.units && body.confirmAnyway !== true) {
    throw new ApplicationError(409, "LOW_STOCK", `Only ${available} usable unit(s) of ${r.bloodGroup} are in stock here.`, { available: String(available) });
  }
  const staffNote = String(body.note || "").trim().slice(0, 300);
  const next = await transition(r, "pending", "confirmed", user, { set: { holdUntil: new Date(now + hours * HOUR), staffNote }, note: staffNote, revision: body.revision, now });
  await activity.record({ organizationId: org._id, branchId: r.branchId, type: "reservation_confirmed", actor: user, data: { reservationId: String(r._id), bloodGroup: r.bloodGroup, units: r.units } });
  await notify({
    userId: r.userId,
    title: "Reservation confirmed",
    message: `${r.bankName} is holding ${r.units} unit(s) of ${r.bloodGroup} for you for ${hours} hour(s). Bring your CNIC and the doctor's request.`,
    link: seekerLink,
    category: "status",
    data: { reservationId: String(r._id) },
    critical: true,
  });
  return { reservation: staffView(next, { canManage: true }), available };
}

async function decline(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  const { r, org } = await access(user, orgId, "reservations.manage", id);
  const reason = String(body.reason || "");
  const staffNote = String(body.note || "").trim().slice(0, 300);
  if (!DECLINE_REASONS.includes(reason)) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { reason: "Choose a reason." });
  if (reason === "other" && staffNote.length < 5) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { note: "Tell the person why." });
  const next = await transition(r, "pending", "declined", user, { set: { declineReason: reason, staffNote }, note: reason, revision: body.revision, now });
  await activity.record({ organizationId: org._id, branchId: r.branchId, type: "reservation_declined", actor: user, data: { reservationId: String(r._id), bloodGroup: r.bloodGroup, units: r.units, reason } });
  const why = {
    no_stock: `doesn't have ${r.bloodGroup} right now`,
    not_reachable: "couldn't reach you",
    needs_doctor_request: "needs a doctor's request form first",
    outside_hours: "can't hand it over at that time",
    other: "can't hold it",
  }[reason];
  await notify({
    userId: r.userId,
    title: "Reservation declined",
    message: `${r.bankName} ${why}. ${staffNote ? `"${staffNote}" ` : ""}Try another blood bank in Find Services.`,
    link: `/directory/bloodbanks?group=${encodeURIComponent(r.bloodGroup)}`,
    category: "status",
    data: { reservationId: String(r._id) },
  });
  return { reservation: staffView(next, { canManage: true }) };
}

/**
 * The seeker collected the blood. With `issueFromStock`, the units are taken from the
 * branch inventory, earliest expiry first, all or nothing.
 */
async function fulfil(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  const { r, org } = await access(user, orgId, "reservations.manage", id);
  if (r.status !== "confirmed") throw new ApplicationError(409, "STALE", "Only a confirmed reservation can be handed over.");
  const inventory = require("./inventory");
  const issued = [];
  if (body.issueFromStock === true) {
    if (!members.roleCan((await Membership.findOne({ userId: user._id, organizationId: org._id, status: "active" }).lean()).role, "inventory.update")) {
      throw new ApplicationError(403, "NOT_ALLOWED", "Taking units from stock needs inventory permission. Hand over without it, and ask the inventory team to record the issue.");
    }
    const today = v.pktToday(now);
    const lots = await Lot.find({ branchId: r.branchId, bloodGroup: r.bloodGroup, component: { $in: ["whole_blood", "red_cells"] }, status: "available", units: { $gt: 0 }, expiresOn: { $gt: today } })
      .sort({ expiresOn: 1, createdAt: 1 })
      .lean();
    if (lots.reduce((a, l) => a + l.units, 0) < r.units) throw new ApplicationError(409, "NOT_ENOUGH_UNITS", "There aren't enough usable units in stock for this reservation.");
    let left = r.units;
    try {
      for (const lot of lots) {
        if (left === 0) break;
        const take = Math.min(left, lot.units);
        try {
          await inventory.takeUnits(lot, take, { now });
        } catch (err) {
          if (err && err.code === "NOT_ENOUGH_UNITS") continue; // someone took them; try the next batch
          throw err;
        }
        issued.push({ lot, units: take });
        left -= take;
      }
      if (left > 0) throw new ApplicationError(409, "NOT_ENOUGH_UNITS", "There aren't enough usable units in stock for this reservation.");
    } catch (err) {
      // Put back what was taken so stock stays right.
      for (const x of issued) {
        await Lot.updateOne({ _id: x.lot._id }, { $inc: { units: x.units, revision: 1 }, $set: { status: "available" } });
      }
      throw err;
    }
  }
  let next;
  try {
    next = await transition(r, "confirmed", "fulfilled", user, { set: { issued: issued.map((x) => ({ lotId: x.lot._id, units: x.units })) }, revision: body.revision, now });
  } catch (err) {
    for (const x of issued) await Lot.updateOne({ _id: x.lot._id }, { $inc: { units: x.units, revision: 1 }, $set: { status: "available" } });
    throw err;
  }
  if (issued.length) {
    const Movement = require("../../models/inventoryMovementModel");
    for (const x of issued) {
      await Movement.create({
        organizationId: org._id,
        branchId: r.branchId,
        lotId: x.lot._id,
        type: "issued",
        bloodGroup: x.lot.bloodGroup,
        component: x.lot.component,
        units: -x.units,
        reservationId: r._id,
        note: `Reservation for ${r.requesterName || "a seeker"}`,
        actorType: "user",
        actorId: user._id,
        actorName: nameOf(user),
      });
    }
    await inventory.syncLevels(r.branchId, { now });
  }
  await activity.record({ organizationId: org._id, branchId: r.branchId, type: "reservation_fulfilled", actor: user, data: { reservationId: String(r._id), bloodGroup: r.bloodGroup, units: r.units, fromStock: issued.length > 0 } });
  await notify({
    userId: r.userId,
    title: "Blood collected",
    message: `${r.bankName} recorded that you collected ${r.units} unit(s) of ${r.bloodGroup}. We hope the patient gets well soon.`,
    link: seekerLink,
    category: "status",
    data: { reservationId: String(r._id) },
  });
  return { reservation: staffView(next, { canManage: true }) };
}

async function noShow(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  const { r, org } = await access(user, orgId, "reservations.manage", id);
  const next = await transition(r, "confirmed", "no_show", user, { revision: body.revision, now });
  await activity.record({ organizationId: org._id, branchId: r.branchId, type: "reservation_no_show", actor: user, data: { reservationId: String(r._id), bloodGroup: r.bloodGroup, units: r.units } });
  await notify({
    userId: r.userId,
    title: "Reservation closed",
    message: `${r.bankName} closed your ${r.bloodGroup} reservation because nobody came to collect it. If you still need blood, make a new reservation.`,
    link: seekerLink,
    category: "status",
    data: { reservationId: String(r._id) },
  });
  return { reservation: staffView(next, { canManage: true }) };
}

// ---- timer -----------------------------------------------------------------------------------

/**
 * Reservations nobody answered within 24 hours, and holds that ran out (plus a short
 * grace), close with a message to the seeker. Safe to run repeatedly and on several
 * servers: each change is conditional on the status.
 */
async function expireDue({ now = Date.now(), limit = 500 } = {}) {
  let expired = 0;
  const unanswered = await Reservation.find({ status: "pending", organizationId: { $ne: null }, createdAt: { $lte: new Date(now - LIMITS.pendingExpiryHours * HOUR) } }).limit(limit).lean();
  for (const r of unanswered) {
    try {
      await transition(r, "pending", "expired", null, { set: { closedReason: "not_answered" }, note: "not_answered", now });
    } catch (_) {
      continue;
    }
    expired += 1;
    await notify({ userId: r.userId, title: "No answer from the blood bank", message: `${r.bankName} didn't answer your ${r.bloodGroup} reservation in time. Please try another blood bank.`, link: `/directory/bloodbanks?group=${encodeURIComponent(r.bloodGroup)}`, category: "status", data: { reservationId: String(r._id) } });
    await notifyBranchStaff(r, { title: "Reservation expired unanswered", message: `A ${r.bloodGroup} reservation from ${r.requesterName || "a seeker"} expired because nobody answered it in ${LIMITS.pendingExpiryHours} hours.` });
    await activity.record({ organizationId: r.organizationId, branchId: r.branchId, type: "reservation_expired", actor: null, actorType: "system", data: { reservationId: String(r._id), bloodGroup: r.bloodGroup, units: r.units, reason: "not_answered" } });
  }
  const lapsed = await Reservation.find({ status: "confirmed", holdUntil: { $lte: new Date(now - LIMITS.noShowGraceHours * HOUR) } }).limit(limit).lean();
  for (const r of lapsed) {
    try {
      await transition(r, "confirmed", "expired", null, { set: { closedReason: "hold_ended" }, note: "hold_ended", now });
    } catch (_) {
      continue;
    }
    expired += 1;
    await notify({ userId: r.userId, title: "Reservation ended", message: `The hold on ${r.bloodGroup} at ${r.bankName} has ended. If you still need blood, call them or make a new reservation.`, link: seekerLink, category: "status", data: { reservationId: String(r._id) } });
    if (r.organizationId) await activity.record({ organizationId: r.organizationId, branchId: r.branchId, type: "reservation_expired", actor: null, actorType: "system", data: { reservationId: String(r._id), bloodGroup: r.bloodGroup, units: r.units, reason: "hold_ended" } });
  }
  return { expired };
}

module.exports = {
  LIMITS,
  DECLINE_REASONS,
  setNotifier,
  create,
  mine,
  cancelBySeeker,
  list,
  get,
  confirm,
  decline,
  fulfil,
  noShow,
  expireDue,
  availableUnits,
  staffView,
  seekerView,
};
