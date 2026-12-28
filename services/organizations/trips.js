// Emergency ambulance requests and trips (Ambulance Services).
//
// A donor or seeker asks one station of a verified ambulance service for an ambulance.
// The station's dispatchers answer: they send a checked, available vehicle with an
// on-duty driver whose licence is valid (atomically, so one vehicle or driver is never
// on two trips), or decline with a reason. The driver moves the trip on (on the way, at
// the pickup, carrying the patient, completed) and shares their position while the
// ambulance is on its way or carrying the patient; the requester sees it until the trip
// ends, when it is removed. Requests nobody answers expire after a few minutes so the
// requester can try another service or call Rescue 1122.
const mongoose = require("mongoose");
const Trip = require("../../models/ambulanceTripModel");
const Vehicle = require("../../models/ambulanceVehicleModel");
const Ambulance = require("../../models/ambulanceModel");
const Branch = require("../../models/organizationBranchModel");
const Organization = require("../../models/organizationModel");
const Membership = require("../../models/organizationMembershipModel");
const User = require("../../models/userMode");
const members = require("./members");
const activity = require("./activity");
const fleet = require("./fleet");
const v = require("./validation");
const { ApplicationError } = require("./applications");
const { validatePhone } = require("../../utils/phone");

const DECLINE_REASONS = ["no_vehicle", "out_of_area", "not_reachable", "duplicate", "other"];
const CANCEL_REASONS = ["not_needed", "found_other", "took_too_long", "other"];
const LIMITS = Object.freeze({
  // A request nobody answers in this time expires (the requester is told to try another
  // service or call 1122). Checked every minute by the job and on every read.
  answerMinutes: 10,
  // Most minutes a dispatcher can give as the arrival estimate.
  etaMax: 240,
});
const MIN = 60 * 1000;
// What the driver (or a dispatcher for them) may do next.
const NEXT = Object.freeze({
  assigned: ["en_route"],
  en_route: ["at_pickup"],
  at_pickup: ["transporting", "completed"],
  transporting: ["completed"],
});
const REQUESTER_CANCELLABLE = ["requested", "assigned", "en_route", "at_pickup"];
const STAFF_CANCELLABLE = ["assigned", "en_route", "at_pickup"];

const isId = (x) => mongoose.isValidObjectId(x);
const same = (a, b) => String(a) === String(b);
const str = (x) => (typeof x === "string" ? x.trim().replace(/\s+/g, " ") : "");
const nameOf = (u) => String((u && u.name) || "Someone");
const firstName = (n) => String(n || "").split(" ")[0];

let notifier = null;
/** Tests capture notifications here instead of sending them. */
function setNotifier(fn) {
  notifier = fn;
}
async function notify(n) {
  if (notifier) return notifier(n);
  return require("../../controllers/notificationController").createNotification(n).catch(() => {});
}

const requesterLink = (t) => `/ambulance-trip/${t._id}`;
const dispatchLink = (t) => `/organization/dispatch/${t.organizationId}?id=${t._id}`;
const driverLink = (t) => `/organization/drive/${t.organizationId}`;

async function notifyRequester(t, title, message) {
  await notify({ userId: t.requesterId, title, message, link: requesterLink(t), category: "requests", data: { tripId: String(t._id) }, critical: true });
}

/** Members who answer requests at this station. */
async function notifyDispatchers(t, { title, message, exceptUserId = null }) {
  const ms = await Membership.find({ organizationId: t.organizationId, status: "active" }).select("userId role branchIds").lean();
  for (const m of ms) {
    if (!members.roleCan(m.role, "dispatch.view", "ambulance") || !members.coversBranch(m, t.branchId)) continue;
    if (exceptUserId && same(m.userId, exceptUserId)) continue;
    await notify({ userId: m.userId, title, message, link: dispatchLink(t), category: "requests", data: { organizationId: String(t.organizationId), tripId: String(t._id) }, critical: true });
  }
}

async function notifyDriver(t, title, message) {
  if (!t.driverUserId) return;
  await notify({ userId: t.driverUserId, title, message, link: driverLink(t), category: "requests", data: { organizationId: String(t.organizationId), tripId: String(t._id) }, critical: true });
}

// ---- views -------------------------------------------------------------------------------

const pointOf = (p) => (p && typeof p.lat === "number" && typeof p.lng === "number" ? { lat: p.lat, lng: p.lng } : null);
const isOpen = (t) => Trip.OPEN_STATUSES.includes(t.status);
const tracked = (t) => Trip.TRACKED_STATUSES.includes(t.status) && t.track && typeof t.track.lat === "number";

function historyView(t) {
  return (t.history || []).map((h) => ({ status: h.status, at: h.at, by: h.by, byName: h.by === "requester" ? "" : h.byName, note: h.note }));
}

/** What the person who asked sees. */
function requesterView(t, { branch = null } = {}) {
  return {
    id: String(t._id),
    serviceName: t.serviceName,
    listingId: String(t.listingId),
    status: t.status,
    condition: t.condition,
    need: t.need,
    patientName: t.patientName,
    note: t.note,
    contactPhone: t.contactPhone,
    pickup: { ...pointOf(t.pickup), address: t.pickup.address },
    destination: t.destination && t.destination.address ? { ...pointOf(t.destination), address: t.destination.address } : null,
    station: branch ? { name: branch.name, phone: branch.phone, location: branch.location ? pointOf({ lat: branch.location.latitude, lng: branch.location.longitude }) : null } : null,
    vehicle: t.vehicleId ? { plate: t.vehicle.plate, kind: t.vehicle.kind } : null,
    driverName: t.driverUserId ? firstName(t.driverName) : "",
    etaMinutes: t.etaMinutes,
    track: tracked(t) ? { lat: t.track.lat, lng: t.track.lng, at: t.track.at } : null,
    declineReason: t.declineReason,
    cancelReason: t.cancelReason,
    cancelledBy: t.cancelledBy,
    staffNote: ["declined", "cancelled"].includes(t.status) ? t.staffNote : "",
    expiresAt: t.status === "requested" ? new Date(new Date(t.createdAt).getTime() + LIMITS.answerMinutes * MIN) : null,
    canCancel: REQUESTER_CANCELLABLE.includes(t.status),
    history: historyView(t),
    createdAt: t.createdAt,
    answeredAt: t.answeredAt,
    endedAt: t.endedAt,
    revision: t.revision,
  };
}

/** What dispatchers and the assigned driver see. */
function staffView(t, { canManage = false, isDriver = false, branchName = "" } = {}) {
  return {
    id: String(t._id),
    branchId: String(t.branchId),
    branchName,
    status: t.status,
    requesterName: t.requesterName,
    contactPhone: t.contactPhone,
    patientName: t.patientName,
    condition: t.condition,
    need: t.need,
    note: t.note,
    pickup: { ...pointOf(t.pickup), address: t.pickup.address },
    destination: t.destination && t.destination.address ? { ...pointOf(t.destination), address: t.destination.address } : null,
    vehicle: t.vehicleId ? { id: String(t.vehicleId), plate: t.vehicle.plate, kind: t.vehicle.kind } : null,
    driver: t.driverUserId ? { userId: String(t.driverUserId), name: t.driverName } : null,
    etaMinutes: t.etaMinutes,
    track: tracked(t) ? { lat: t.track.lat, lng: t.track.lng, at: t.track.at } : null,
    declineReason: t.declineReason,
    cancelReason: t.cancelReason,
    cancelledBy: t.cancelledBy,
    staffNote: t.staffNote,
    expiresAt: t.status === "requested" ? new Date(new Date(t.createdAt).getTime() + LIMITS.answerMinutes * MIN) : null,
    canManage,
    next: (canManage || isDriver) && NEXT[t.status] ? NEXT[t.status] : [],
    canCancel: canManage && STAFF_CANCELLABLE.includes(t.status),
    history: historyView(t),
    createdAt: t.createdAt,
    answeredAt: t.answeredAt,
    endedAt: t.endedAt,
    revision: t.revision,
  };
}

// ---- requester ---------------------------------------------------------------------------

function validatePoint(p, { required, label }) {
  const out = { lat: null, lng: null, address: "" };
  if (!p || typeof p !== "object") return required ? { error: `Enter the ${label} address.` } : { value: out };
  out.address = str(p.address).slice(0, 200);
  if (required && out.address.length < 5) return { error: `Enter the ${label} address.` };
  if (p.lat !== undefined && p.lat !== null && p.lng !== undefined && p.lng !== null) {
    const lat = Number(p.lat);
    const lng = Number(p.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return { error: `The ${label} location isn't valid.` };
    out.lat = lat;
    out.lng = lng;
  }
  return { value: out };
}

/** A bookable listing: published by a verified ambulance service, shown, station active. */
async function bookable(listingId) {
  if (!isId(listingId)) throw new ApplicationError(404, "NOT_FOUND", "Ambulance service not found.");
  const l = await Ambulance.findById(listingId).lean();
  if (!l || !l.organizationId || !l.branchId) throw new ApplicationError(404, "NOT_FOUND", "Ambulance service not found.");
  if (l.isVerified !== true || l.isSuspended === true) throw new ApplicationError(409, "NOT_AVAILABLE", "This ambulance service isn't taking requests right now.");
  const [org, branch] = await Promise.all([Organization.findById(l.organizationId).lean(), Branch.findById(l.branchId).lean()]);
  if (!org || org.status !== "verified" || org.type !== "ambulance" || !branch || branch.status !== "active") {
    throw new ApplicationError(409, "NOT_AVAILABLE", "This ambulance service isn't taking requests right now.");
  }
  return { listing: l, org, branch };
}

async function create(user, body = {}, { now = Date.now() } = {}) {
  const errors = {};
  if (!Trip.CONDITIONS.includes(body.condition)) errors.condition = "Choose what happened.";
  const need = body.need === undefined || body.need === "" ? "any" : body.need;
  if (!Trip.NEEDS.includes(need)) errors.need = "Choose the type of ambulance.";
  const phone = validatePhone(body.contactPhone);
  if (phone.error) errors.contactPhone = phone.error;
  const pickup = validatePoint(body.pickup, { required: true, label: "pickup" });
  if (pickup.error) errors.pickup = pickup.error;
  const destination = validatePoint(body.destination, { required: false, label: "destination" });
  if (destination.error) errors.destination = destination.error;
  const patientName = str(body.patientName).slice(0, 60);
  const note = str(body.note).slice(0, 300);
  if (Object.keys(errors).length) throw new ApplicationError(400, "VALIDATION_FAILED", Object.values(errors)[0], errors);

  const { listing, org, branch } = await bookable(body.listingId);
  const { isBlockedBetween } = require("../../utils/blocks");
  if (await isBlockedBetween(user._id, listing.user)) throw new ApplicationError(403, "BLOCKED", "This service isn't available to you.");
  const me = await User.findById(user._id).select("name").lean();
  let t;
  try {
    t = await Trip.create({
      requesterId: user._id,
      requesterName: (me && me.name) || "",
      contactPhone: phone.value,
      patientName,
      condition: body.condition,
      note,
      need,
      pickup: pickup.value,
      destination: destination.value,
      organizationId: org._id,
      branchId: branch._id,
      listingId: listing._id,
      serviceName: listing.name,
      history: [{ status: "requested", at: new Date(now), by: "requester" }],
    });
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "OPEN_REQUEST_EXISTS", "You already have an ambulance request open. Cancel it first if you need another service.");
    throw err;
  }
  await notifyDispatchers(t, { title: "Ambulance needed", message: `${pickup.value.address}. Answer within ${LIMITS.answerMinutes} minutes.` });
  await activity.record({ organizationId: org._id, branchId: branch._id, type: "trip_requested", data: { tripId: String(t._id), condition: t.condition } });
  return requesterView(t.toObject(), { branch });
}

async function mine(user, { now = Date.now() } = {}) {
  await expireDue({ now, requesterId: user._id });
  const rows = await Trip.find({ requesterId: user._id }).sort({ createdAt: -1 }).limit(30).lean();
  const branches = await Branch.find({ _id: { $in: rows.map((r) => r.branchId) } }).select("name phone location").lean();
  return rows.map((t) => requesterView(t, { branch: branches.find((b) => same(b._id, t.branchId)) }));
}

async function getForRequester(user, id, { now = Date.now() } = {}) {
  if (!isId(id)) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  await expireDue({ now, requesterId: user._id });
  const t = await Trip.findOne({ _id: id, requesterId: user._id }).lean();
  if (!t) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  const branch = await Branch.findById(t.branchId).select("name phone location").lean();
  return requesterView(t, { branch });
}

async function cancelByRequester(user, id, body = {}, { now = Date.now() } = {}) {
  if (!isId(id)) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  const reason = CANCEL_REASONS.includes(body.reason) ? body.reason : "not_needed";
  const t = await Trip.findOne({ _id: id, requesterId: user._id }).lean();
  if (!t) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  if (!REQUESTER_CANCELLABLE.includes(t.status)) {
    throw new ApplicationError(409, t.status === "transporting" ? "IN_PROGRESS" : "ALREADY_CLOSED", t.status === "transporting" ? "The patient is already in the ambulance." : "This request is already closed.");
  }
  const next = await transition(t, REQUESTER_CANCELLABLE, "cancelled", { by: "requester" }, { set: { cancelReason: reason, cancelledBy: "requester" }, now });
  await release(next);
  await notifyDispatchers(next, { title: "Ambulance request cancelled", message: `The requester cancelled (${reason.replace(/_/g, " ")}).` });
  if (t.status !== "requested") await notifyDriver(next, "Trip cancelled", "The requester cancelled this trip. You're free for the next one.");
  await activity.record({ organizationId: t.organizationId, branchId: t.branchId, type: "trip_cancelled", data: { tripId: String(t._id), by: "requester", reason } });
  const branch = await Branch.findById(t.branchId).select("name phone location").lean();
  return requesterView(next, { branch });
}

// ---- shared ------------------------------------------------------------------------------

/**
 * Moves a trip from one status to the next, only if nobody else did first. `actor` is
 * { by: "requester" | "staff" | "driver" | "system", user }.
 */
async function transition(t, from, to, actor, { set = {}, note = "", revision, now = Date.now() } = {}) {
  const filter = { _id: t._id, status: { $in: [].concat(from) } };
  if (revision !== undefined && revision !== null && revision !== "") filter.revision = Number(revision);
  const ended = !Trip.OPEN_STATUSES.includes(to);
  const update = {
    $set: { status: to, open: !ended, ...(ended ? { endedAt: new Date(now) } : {}), ...set },
    $push: { history: { status: to, at: new Date(now), by: actor.by, byName: actor.user ? nameOf(actor.user) : "", note } },
    $inc: { revision: 1 },
  };
  if (ended) update.$set.track = { lat: null, lng: null, at: null };
  const next = await Trip.findOneAndUpdate(filter, update, { new: true }).lean();
  if (!next) {
    const fresh = await Trip.findById(t._id).select("status").lean();
    throw new ApplicationError(409, "STALE", fresh && fresh.status !== t.status ? "Someone already answered this request." : "This request changed. Reload it.");
  }
  return next;
}

/** Frees the vehicle and driver held by a trip that ended. */
async function release(t) {
  await Promise.all([
    Vehicle.updateOne({ currentTripId: t._id }, { $set: { status: "available", currentTripId: null }, $inc: { revision: 1 } }),
    Membership.updateOne({ "driver.currentTripId": t._id }, { $set: { "driver.currentTripId": null } }),
  ]);
}

// ---- dispatchers ---------------------------------------------------------------------------

async function access(user, orgId, permission, tripId) {
  if (!isId(tripId)) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  const pre = await fleet.access(user, orgId, permission);
  const t = await Trip.findOne({ _id: tripId, organizationId: pre.org._id }).lean();
  if (!t) throw new ApplicationError(404, "NOT_FOUND", "Request not found.");
  const ctx = await fleet.access(user, orgId, permission, t.branchId);
  return { ...ctx, t };
}

async function list(user, orgId, { branchId = null, status = "open", before = null, limit = 30, now = Date.now() } = {}) {
  const { membership, org } = await fleet.access(user, orgId, "dispatch.view", branchId);
  await expireDue({ now, organizationId: org._id });
  const filter = { organizationId: org._id };
  if (branchId) filter.branchId = branchId;
  else if ((membership.branchIds || []).length) filter.branchId = { $in: membership.branchIds };
  if (status === "open") filter.status = { $in: Trip.OPEN_STATUSES };
  else if (status === "closed") filter.status = { $nin: Trip.OPEN_STATUSES };
  else if (Trip.STATUSES.includes(status)) filter.status = status;
  if (before && isId(before)) {
    const last = await Trip.findById(before).select("createdAt").lean();
    if (last) filter.$or = [{ createdAt: { $lt: last.createdAt } }, { createdAt: last.createdAt, _id: { $lt: last._id } }];
  }
  const n = Math.min(100, Math.max(1, Number(limit) || 30));
  const rows = await Trip.find(filter).sort({ createdAt: status === "open" ? 1 : -1, _id: status === "open" ? 1 : -1 }).limit(n + 1).lean();
  const canManage = members.roleCan(membership.role, "dispatch.manage") && org.status === "verified";
  const branches = await Branch.find({ organizationId: org._id }).select("name").lean();
  const bn = (id) => (branches.find((b) => same(b._id, id)) || {}).name || "";
  // Requests waiting for an answer first, then trips under way.
  const order = { requested: 0, assigned: 1, en_route: 2, at_pickup: 3, transporting: 4 };
  const items = rows.slice(0, n).map((t) => staffView(t, { canManage, branchName: bn(t.branchId) }));
  if (status === "open") items.sort((a, b) => order[a.status] - order[b.status] || new Date(a.createdAt) - new Date(b.createdAt));
  const counts = await Trip.aggregate([
    { $match: { organizationId: org._id, open: true, ...(filter.branchId ? { branchId: filter.branchId } : {}) } },
    { $group: { _id: "$status", n: { $sum: 1 } } },
  ]);
  return {
    items,
    hasMore: rows.length > n,
    canManage,
    counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
    declineReasons: DECLINE_REASONS,
    limits: { answerMinutes: LIMITS.answerMinutes, etaMax: LIMITS.etaMax },
  };
}

/** One request, with the vehicles and drivers that could be sent (for dispatchers). */
async function get(user, orgId, id, { now = Date.now() } = {}) {
  await expireDue({ now, tripId: id });
  const { t, membership, org } = await access(user, orgId, "dispatch.view", id);
  const canManage = members.roleCan(membership.role, "dispatch.manage") && org.status === "verified";
  const branch = await Branch.findById(t.branchId).select("name").lean();
  let options = null;
  if (canManage && t.status === "requested") options = await dispatchOptions(org, membership, t, { now });
  return { trip: staffView(t, { canManage, branchName: branch ? branch.name : "" }), options };
}

/** Vehicles and drivers in the dispatcher's stations, ready ones first, with why others aren't. */
async function dispatchOptions(org, membership, t, { now = Date.now() } = {}) {
  const today = v.pktToday(now);
  const vf = { organizationId: org._id, retiredAt: null };
  if ((membership.branchIds || []).length) vf.branchId = { $in: membership.branchIds };
  const [vehicles, drivers, branches] = await Promise.all([
    Vehicle.find(vf).lean(),
    Membership.find({ organizationId: org._id, status: "active", role: "driver" }).lean(),
    Branch.find({ organizationId: org._id }).select("name").lean(),
  ]);
  const users = await User.find({ _id: { $in: drivers.map((d) => d.userId) } }).select("name").lean();
  const bn = (id) => (branches.find((b) => same(b._id, id)) || {}).name || "";
  const fits = (veh) => t.need === "any" || veh.kind === t.need || (t.need === "bls" && veh.kind === "als");
  const vs = vehicles
    .map((veh) => ({ id: String(veh._id), plate: veh.plateDisplay, kind: veh.kind, branchId: String(veh.branchId), branchName: bn(veh.branchId), sameStation: same(veh.branchId, t.branchId), fitsNeed: fits(veh), block: fleet.dispatchBlock(veh, today) }))
    .sort((a, b) => (a.block ? 1 : 0) - (b.block ? 1 : 0) || (b.sameStation ? 1 : 0) - (a.sameStation ? 1 : 0) || (b.fitsNeed ? 1 : 0) - (a.fitsNeed ? 1 : 0));
  const ds = drivers
    .filter((d) => !(d.branchIds || []).length || d.branchIds.some((b) => members.coversBranch(membership, b)))
    .map((d) => ({ userId: String(d.userId), name: (users.find((u) => same(u._id, d.userId)) || {}).name || "", block: fleet.driverBlock(d, today), worksHere: !(d.branchIds || []).length || d.branchIds.some((b) => same(b, t.branchId)) }))
    .sort((a, b) => (a.block ? 1 : 0) - (b.block ? 1 : 0) || (b.worksHere ? 1 : 0) - (a.worksHere ? 1 : 0));
  return { vehicles: vs, drivers: ds };
}

/**
 * Sends a vehicle and driver. Both are taken atomically (a vehicle that another
 * dispatcher just sent, or a driver who just went off duty, is refused), and given back
 * if the request changed in the meantime.
 */
async function assign(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  await expireDue({ now, tripId: id });
  const { t, membership, org } = await access(user, orgId, "dispatch.manage", id);
  if (org.status !== "verified") throw new ApplicationError(423, "ORGANIZATION_SUSPENDED", "This organization is suspended.");
  if (t.status !== "requested") throw new ApplicationError(409, "STALE", "Someone already answered this request.");
  const errors = {};
  if (!isId(body.vehicleId)) errors.vehicleId = "Choose a vehicle.";
  if (!isId(body.driverUserId)) errors.driverUserId = "Choose a driver.";
  const eta = Number(body.etaMinutes);
  if (!Number.isInteger(eta) || eta < 1 || eta > LIMITS.etaMax) errors.etaMinutes = `Give the arrival time in minutes (1 to ${LIMITS.etaMax}).`;
  if (Object.keys(errors).length) throw new ApplicationError(400, "VALIDATION_FAILED", Object.values(errors)[0], errors);
  const today = v.pktToday(now);

  const veh = await Vehicle.findOne({ _id: body.vehicleId, organizationId: org._id, retiredAt: null }).lean();
  if (!veh || !members.coversBranch(membership, veh.branchId)) throw new ApplicationError(404, "NOT_FOUND", "Vehicle not found.");
  const vBlock = fleet.dispatchBlock(veh, today);
  if (vBlock) throw new ApplicationError(409, "VEHICLE_NOT_READY", "This vehicle can't be sent right now.", { vehicleId: vBlock });
  const driverM = await Membership.findOne({ organizationId: org._id, userId: body.driverUserId, status: "active", role: "driver" }).lean();
  if (!driverM) throw new ApplicationError(404, "NOT_FOUND", "Driver not found.");
  const dBlock = fleet.driverBlock(driverM, today);
  if (dBlock) throw new ApplicationError(409, "DRIVER_NOT_READY", "This driver can't take a trip right now.", { driverUserId: dBlock });

  const took = await Vehicle.findOneAndUpdate(
    { _id: veh._id, retiredAt: null, status: "available", currentTripId: null, "verification.status": "verified", "registration.expiryDate": { $gt: today } },
    { $set: { status: "on_trip", currentTripId: t._id }, $inc: { revision: 1 } },
    { new: true },
  ).lean();
  if (!took) throw new ApplicationError(409, "VEHICLE_NOT_READY", "Another dispatcher just sent this vehicle. Choose another.", { vehicleId: "ON_TRIP" });
  const giveBackVehicle = () => Vehicle.updateOne({ _id: veh._id, currentTripId: t._id }, { $set: { status: "available", currentTripId: null }, $inc: { revision: 1 } });
  const tookDriver = await Membership.findOneAndUpdate(
    { _id: driverM._id, status: "active", "driver.onDuty": true, "driver.currentTripId": null, "driver.licenceExpiry": { $gt: today } },
    { $set: { "driver.currentTripId": t._id } },
    { new: true },
  ).lean();
  if (!tookDriver) {
    await giveBackVehicle();
    throw new ApplicationError(409, "DRIVER_NOT_READY", "This driver was just given another trip or went off duty. Choose another.", { driverUserId: "ON_TRIP" });
  }
  const driverUser = await User.findById(driverM.userId).select("name").lean();
  let next;
  try {
    next = await transition(t, "requested", "assigned", { by: "staff", user }, {
      set: {
        vehicleId: veh._id,
        vehicle: { plate: veh.plateDisplay, kind: veh.kind },
        driverUserId: driverM.userId,
        driverName: (driverUser && driverUser.name) || "",
        etaMinutes: eta,
        answeredAt: new Date(now),
        staffNote: str(body.note).slice(0, 300),
      },
      revision: body.revision,
      now,
    });
  } catch (err) {
    await giveBackVehicle();
    await Membership.updateOne({ _id: driverM._id, "driver.currentTripId": t._id }, { $set: { "driver.currentTripId": null } });
    throw err;
  }
  await notifyRequester(next, "Ambulance on its way", `${next.serviceName} is sending ${veh.plateDisplay}. About ${eta} minutes.`);
  await notifyDriver(next, "New trip", `Pick up at ${next.pickup.address}.`);
  await notifyDispatchers(next, { title: "Ambulance sent", message: `${veh.plateDisplay} is going to ${next.pickup.address}.`, exceptUserId: user._id });
  await activity.record({ organizationId: org._id, branchId: t.branchId, type: "trip_assigned", actor: user, data: { tripId: String(t._id), plate: veh.plateDisplay, driverName: next.driverName, eta } });
  return { trip: staffView(next, { canManage: true }) };
}

async function decline(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  await expireDue({ now, tripId: id });
  const { t, org } = await access(user, orgId, "dispatch.manage", id);
  if (org.status !== "verified") throw new ApplicationError(423, "ORGANIZATION_SUSPENDED", "This organization is suspended.");
  const reason = String(body.reason || "");
  const note = str(body.note).slice(0, 300);
  if (!DECLINE_REASONS.includes(reason)) throw new ApplicationError(400, "VALIDATION_FAILED", "Choose a reason.", { reason: "Choose a reason." });
  if (reason === "other" && note.length < 3) throw new ApplicationError(400, "VALIDATION_FAILED", "Say why.", { note: "Say why." });
  const next = await transition(t, "requested", "declined", { by: "staff", user }, { set: { declineReason: reason, staffNote: note, answeredAt: new Date(now) }, note, revision: body.revision, now });
  await notifyRequester(next, "Ambulance not available", `${next.serviceName} can't send an ambulance. Try another service now, or call Rescue 1122 on 1122.`);
  await activity.record({ organizationId: org._id, branchId: t.branchId, type: "trip_declined", actor: user, data: { tripId: String(t._id), reason } });
  return { trip: staffView(next, { canManage: true }) };
}

async function cancelByStaff(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  const { t, org } = await access(user, orgId, "dispatch.manage", id);
  const note = str(body.note).slice(0, 300);
  if (note.length < 3) throw new ApplicationError(400, "VALIDATION_FAILED", "Say why the trip is cancelled.", { note: "Say why." });
  if (!STAFF_CANCELLABLE.includes(t.status)) throw new ApplicationError(409, "STALE", t.status === "requested" ? "Decline the request instead." : "This trip can't be cancelled now.");
  const next = await transition(t, STAFF_CANCELLABLE, "cancelled", { by: "staff", user }, { set: { cancelReason: "staff", cancelledBy: "staff", staffNote: note }, note, revision: body.revision, now });
  await release(next);
  await notifyRequester(next, "Ambulance trip cancelled", `${next.serviceName} cancelled the trip: ${note}. If you still need help, call Rescue 1122 on 1122.`);
  if (!same(next.driverUserId, user._id)) await notifyDriver(next, "Trip cancelled", note);
  await activity.record({ organizationId: org._id, branchId: t.branchId, type: "trip_cancelled", actor: user, data: { tripId: String(t._id), by: "staff" } });
  return { trip: staffView(next, { canManage: true }) };
}

// ---- drivers -----------------------------------------------------------------------------

/** The assigned driver, or a dispatcher, moves the trip on. */
async function advance(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  const to = String(body.status || "");
  if (!isId(id)) throw new ApplicationError(404, "NOT_FOUND", "Trip not found.");
  const pre = await fleet.access(user, orgId, "org.view");
  const isDispatcher = members.roleCan(pre.membership.role, "dispatch.manage", "ambulance");
  const { t, org } = await access(user, orgId, isDispatcher ? "dispatch.manage" : "trips.drive", id);
  if (!isDispatcher && !same(t.driverUserId, user._id)) throw new ApplicationError(403, "NOT_YOUR_TRIP", "This trip was given to another driver.");
  const allowed = NEXT[t.status] || [];
  if (!allowed.includes(to)) throw new ApplicationError(409, "STALE", "This trip can't move to that step. Reload it.");
  const note = str(body.note).slice(0, 300);
  if (t.status === "at_pickup" && to === "completed" && note.length < 3) {
    throw new ApplicationError(400, "VALIDATION_FAILED", "Say why the patient wasn't taken (for example, treated on site or refused).", { note: "Say why." });
  }
  const next = await transition(t, t.status, to, { by: isDispatcher && !same(t.driverUserId, user._id) ? "staff" : "driver", user }, { note, revision: body.revision, now });
  if (to === "completed") await release(next);
  const msgs = {
    en_route: ["Ambulance on the way", `${next.vehicle.plate} has left and is on its way to you.`],
    at_pickup: ["Ambulance has arrived", `${next.vehicle.plate} is at the pickup point.`],
    transporting: ["On the way to hospital", next.destination && next.destination.address ? `Heading to ${next.destination.address}.` : "The patient is in the ambulance."],
    completed: ["Trip completed", `${next.serviceName} completed the trip. We hope the patient is well.`],
  };
  if (msgs[to]) await notifyRequester(next, msgs[to][0], msgs[to][1]);
  if (to === "completed") await notifyDispatchers(next, { title: "Trip completed", message: `${next.vehicle.plate} is available again.`, exceptUserId: user._id });
  await activity.record({ organizationId: org._id, branchId: t.branchId, type: `trip_${to}`, actor: user, data: { tripId: String(t._id), plate: next.vehicle.plate } });
  return { trip: staffView(next, { canManage: isDispatcher, isDriver: same(next.driverUserId, user._id) }) };
}

/** The driver shares where the ambulance is (only while on the way or carrying the patient). */
async function location(user, orgId, id, body = {}, { now = Date.now() } = {}) {
  const { t } = await access(user, orgId, "trips.drive", id);
  if (!same(t.driverUserId, user._id)) throw new ApplicationError(403, "NOT_YOUR_TRIP", "This trip was given to another driver.");
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new ApplicationError(400, "VALIDATION_FAILED", "Location isn't valid.", { lat: "Invalid." });
  }
  const r = await Trip.updateOne(
    { _id: t._id, driverUserId: user._id, status: { $in: Trip.TRACKED_STATUSES } },
    { $set: { track: { lat, lng, at: new Date(now) } } },
  );
  if (!r.matchedCount) throw new ApplicationError(409, "NOT_TRACKING", "Location is shared only while the ambulance is on its way or carrying the patient.");
  return { ok: true, at: new Date(now) };
}

/** The driver's current trip and their last trips. */
async function driverTrips(user, orgId, { now = Date.now() } = {}) {
  const { membership, org } = await fleet.access(user, orgId, "trips.drive");
  const rows = await Trip.find({ organizationId: org._id, driverUserId: user._id }).sort({ createdAt: -1 }).limit(20).lean();
  const current = rows.find(isOpen) || null;
  const today = v.pktToday(now);
  const d = membership.driver || {};
  return {
    current: current ? staffView(current, { isDriver: true }) : null,
    recent: rows.filter((t) => !isOpen(t)).slice(0, 10).map((t) => staffView(t, { isDriver: true })),
    you: {
      onDuty: !!d.onDuty,
      licence: d.licenceNumber ? { expiryDate: d.licenceExpiry, valid: d.licenceExpiry > today } : null,
      block: fleet.driverBlock(membership, today),
    },
  };
}

// ---- timer ---------------------------------------------------------------------------------

/**
 * Requests nobody answered in time expire. Run by the job every minute and before reads,
 * scoped to the caller so a quiet server still expires them on time.
 */
async function expireDue({ now = Date.now(), requesterId = null, organizationId = null, tripId = null, limit = 200 } = {}) {
  const filter = { status: "requested", createdAt: { $lte: new Date(now - LIMITS.answerMinutes * MIN) } };
  if (requesterId) filter.requesterId = requesterId;
  if (organizationId) filter.organizationId = organizationId;
  if (tripId) {
    if (!isId(tripId)) return 0;
    filter._id = tripId;
  }
  const due = await Trip.find(filter).limit(limit).lean();
  let n = 0;
  for (const t of due) {
    const next = await Trip.findOneAndUpdate(
      { _id: t._id, status: "requested" },
      { $set: { status: "expired", open: false, endedAt: new Date(now) }, $push: { history: { status: "expired", at: new Date(now), by: "system" } }, $inc: { revision: 1 } },
      { new: true },
    ).lean();
    if (!next) continue;
    n += 1;
    await notifyRequester(next, "No answer from the ambulance service", `${next.serviceName} didn't answer in ${LIMITS.answerMinutes} minutes. Try another service, or call Rescue 1122 on 1122.`);
    await notifyDispatchers(next, { title: "Ambulance request missed", message: `A request from ${next.pickup.address} expired without an answer.` });
    await activity.record({ organizationId: next.organizationId, branchId: next.branchId, type: "trip_expired", data: { tripId: String(next._id) } });
  }
  return n;
}

/**
 * The requester's account is being deleted: their open request ends, the vehicle and
 * driver are free, and the station is told. Nothing changes once the patient is on board.
 */
async function closeForRequester(requesterId, { now = Date.now() } = {}) {
  for (const t of await Trip.find({ requesterId, status: { $in: REQUESTER_CANCELLABLE } }).lean()) {
    const next = await transition(t, REQUESTER_CANCELLABLE, "cancelled", { by: "system" }, { set: { cancelReason: "account_deleted", cancelledBy: "system" }, note: "account_deleted", now }).catch((err) => {
      if (err.code !== "STALE") throw err;
    });
    if (!next) continue; // it ended or moved on at this moment
    await release(next);
    await notifyDispatchers(next, { title: "Ambulance request cancelled", message: "The requester deleted their account, so this request ended." });
    if (next.driverUserId) await notifyDriver(next, "Trip cancelled", "The requester deleted their account, so this trip ended. You're free for the next one.");
    await activity.record({ organizationId: next.organizationId, branchId: next.branchId, type: "trip_cancelled", data: { tripId: String(next._id), by: "system", reason: "account_deleted" } });
  }
}

/** Ends requests of a suspended service that nobody answered yet. */
async function closeWaiting(organizationId, reason, { now = Date.now() } = {}) {
  return closeWhere({ organizationId, status: "requested" }, reason, { now });
}

/** Ends open requests and trips of a station that closed. */
async function closeForBranch(branchId, reason, { now = Date.now() } = {}) {
  return closeWhere({ branchId, open: true }, reason, { now });
}

async function closeWhere(filter, reason, { now = Date.now() } = {}) {
  const open = await Trip.find(filter).lean();
  for (const t of open) {
    const next = await Trip.findOneAndUpdate(
      { _id: t._id, status: t.status },
      {
        $set: { status: "cancelled", open: false, cancelledBy: "system", cancelReason: reason, endedAt: new Date(now), track: { lat: null, lng: null, at: null } },
        $push: { history: { status: "cancelled", at: new Date(now), by: "system", note: reason } },
        $inc: { revision: 1 },
      },
      { new: true },
    ).lean();
    if (!next) continue;
    await release(next);
    await notifyRequester(next, "Ambulance request closed", `${next.serviceName} can't take this request any more. If you still need help, call Rescue 1122 on 1122.`);
  }
  return open.length;
}

module.exports = {
  LIMITS,
  DECLINE_REASONS,
  CANCEL_REASONS,
  NEXT,
  setNotifier,
  notifyAny: (n) => notify(n),
  requesterView,
  staffView,
  create,
  mine,
  getForRequester,
  cancelByRequester,
  list,
  get,
  assign,
  decline,
  cancelByStaff,
  advance,
  location,
  driverTrips,
  expireDue,
  closeForBranch,
  closeForRequester,
  closeWaiting,
};
