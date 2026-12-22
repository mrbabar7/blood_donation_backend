// Fleet of a verified ambulance service: its vehicles (by station) and its drivers.
//
//   vehicles  the owner or a manager adds and edits them (fleet.manage); the platform
//             checks each vehicle's Rescue 1122 registration before it can be dispatched
//             (verifyVehicle, admin only). Availability (available, off duty, maintenance)
//             is set by fleet.manage or dispatch.manage; "on trip" only by dispatch.
//   drivers   members with the driver role. The owner or a manager records their driving
//             licence; a driver can't be given a trip without a licence that is valid
//             today. Drivers go on and off duty themselves (or a dispatcher does it).
const mongoose = require("mongoose");
const Vehicle = require("../../models/ambulanceVehicleModel");
const Trip = require("../../models/ambulanceTripModel");
const Branch = require("../../models/organizationBranchModel");
const Membership = require("../../models/organizationMembershipModel");
const User = require("../../models/userMode");
const members = require("./members");
const activity = require("./activity");
const v = require("./validation");
const { ApplicationError } = require("./applications");

const isId = (x) => mongoose.isValidObjectId(x);
const str = (x) => (typeof x === "string" ? x.trim().replace(/\s+/g, " ") : "");
const same = (a, b) => String(a) === String(b);
const SETTABLE_STATUSES = ["available", "off_duty", "maintenance"];
const VERIFY_METHODS = ["pes_phone", "pes_letter", "pes_office_visit"];
const PLATE = /^[A-Z]{1,4}[A-Z0-9]{1,8}$/;
// Warn this many days before a vehicle registration or driving licence expires.
const WARNING_DAYS = 30;

const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

async function access(user, orgId, permission, branchId = null) {
  if (branchId && !isId(branchId)) throw new ApplicationError(404, "NOT_FOUND", "Station not found.");
  const ctx = await members.requireOrgPermission(user._id, orgId, permission, { branchId });
  if (ctx.org.type !== "ambulance") throw new ApplicationError(404, "NOT_FOUND", "This isn't part of this organization.");
  return ctx;
}

async function activeBranch(org, branchId) {
  if (!isId(branchId)) throw new ApplicationError(400, "VALIDATION_FAILED", "Choose a station.", { branchId: "Choose a station." });
  const b = await Branch.findOne({ _id: branchId, organizationId: org._id }).lean();
  if (!b) throw new ApplicationError(404, "NOT_FOUND", "Station not found.");
  if (b.status !== "active") throw new ApplicationError(409, "BRANCH_NOT_ACTIVE", "This station isn't active.");
  return b;
}

/** Why a vehicle can't be sent on a trip today, or "" when it can. */
function dispatchBlock(veh, today) {
  if (veh.retiredAt) return "RETIRED";
  if (!veh.verification || veh.verification.status !== "verified") return veh.verification && veh.verification.status === "rejected" ? "REGISTRATION_REJECTED" : "NOT_CHECKED";
  if (veh.registration.expiryDate <= today) return "REGISTRATION_EXPIRED";
  if (veh.status !== "available") return veh.status === "on_trip" ? "ON_TRIP" : "NOT_AVAILABLE";
  return "";
}

function vehicleView(veh, { today, branchName = "" } = {}) {
  return {
    id: String(veh._id),
    branchId: String(veh.branchId),
    branchName,
    plate: veh.plateDisplay,
    kind: veh.kind,
    make: veh.make,
    model: veh.model,
    year: veh.year,
    equipment: veh.equipment || [],
    registration: {
      number: veh.registration.number,
      expiryDate: veh.registration.expiryDate,
      daysLeft: daysBetween(today, veh.registration.expiryDate),
    },
    verification: { status: veh.verification.status, note: veh.verification.status === "rejected" ? veh.verification.note : "", at: veh.verification.at },
    status: veh.status,
    currentTripId: veh.currentTripId ? String(veh.currentTripId) : null,
    dispatchBlock: dispatchBlock(veh, today),
    revision: veh.revision,
    updatedAt: veh.updatedAt,
  };
}

/** Why a driver can't be given a trip today, or "" when they can. */
function driverBlock(m, today) {
  const d = m.driver || {};
  if (!d.licenceNumber || !d.licenceExpiry) return "NO_LICENCE";
  if (d.licenceExpiry <= today) return "LICENCE_EXPIRED";
  if (!d.onDuty) return "OFF_DUTY";
  if (d.currentTripId) return "ON_TRIP";
  return "";
}

function driverView(m, u, { today, canManage }) {
  const d = m.driver || {};
  return {
    userId: String(m.userId),
    membershipId: String(m._id),
    name: (u && u.name) || "",
    phone: (u && u.phone) || "",
    branchIds: (m.branchIds || []).map(String),
    licence: d.licenceNumber
      ? { number: canManage ? d.licenceNumber : `••••${d.licenceNumber.slice(-3)}`, expiryDate: d.licenceExpiry, daysLeft: daysBetween(today, d.licenceExpiry), checkedAt: d.checkedAt }
      : null,
    onDuty: !!d.onDuty,
    onDutySince: d.onDutySince || null,
    currentTripId: d.currentTripId ? String(d.currentTripId) : null,
    dispatchBlock: driverBlock(m, today),
  };
}

/** Plate as typed ("LES 1234", "les-1234") to the stored key and display forms. */
function plateOf(value) {
  const display = str(value).toUpperCase().replace(/\s*-\s*/g, "-");
  const key = v.normalizeKey(value);
  return { key, display };
}

function validateVehicle(body = {}, { now = Date.now(), partial = false } = {}) {
  const errors = {};
  const out = {};
  const today = v.pktToday(now);
  if (!partial || "plate" in body) {
    const p = plateOf(body.plate);
    if (!PLATE.test(p.key) || p.display.length > 20) errors.plate = "Enter the number plate, for example LES-1234.";
    else Object.assign(out, { plate: p.key, plateDisplay: p.display });
  }
  if (!partial || "kind" in body) {
    if (!Vehicle.KINDS.includes(body.kind)) errors.kind = "Choose the type of ambulance.";
    else out.kind = body.kind;
  }
  for (const k of ["make", "model"]) {
    if (k in body) {
      const s = str(body[k]);
      if (s.length > 40) errors[k] = "Use up to 40 characters.";
      else out[k] = s;
    }
  }
  if ("year" in body) {
    if (body.year === null || body.year === "") out.year = null;
    else {
      const y = Number(body.year);
      const max = new Date(now).getUTCFullYear() + 1;
      if (!Number.isInteger(y) || y < 1980 || y > max) errors.year = `Enter a year from 1980 to ${max}.`;
      else out.year = y;
    }
  }
  if ("equipment" in body) {
    const list = Array.isArray(body.equipment) ? [...new Set(body.equipment)] : null;
    if (!list || list.some((e) => !Vehicle.EQUIPMENT.includes(e))) errors.equipment = "Choose equipment from the list.";
    else out.equipment = list;
  }
  if (!partial || "registrationNumber" in body) {
    const n = str(body.registrationNumber);
    if (n.length < 3 || n.length > 40 || !/^[A-Za-z0-9][A-Za-z0-9 ./\-]*$/.test(n)) errors.registrationNumber = "Enter the Rescue 1122 registration number.";
    else out["registration.number"] = n;
  }
  if (!partial || "registrationExpiry" in body) {
    const d = v.parseDay(body.registrationExpiry);
    if (!d) errors.registrationExpiry = "Enter the registration expiry date.";
    else if (d <= today) errors.registrationExpiry = "This registration has expired. Renew it with Rescue 1122 first.";
    else out["registration.expiryDate"] = d;
  }
  if (Object.keys(errors).length) throw new ApplicationError(400, "VALIDATION_FAILED", "Check the highlighted fields.", errors);
  return out;
}

async function branchNames(orgId) {
  const bs = await Branch.find({ organizationId: orgId }).select("name status isMain").lean();
  return { list: bs, nameOf: (id) => (bs.find((b) => same(b._id, id)) || {}).name || "" };
}

/** Vehicles the member can see, with counts by status. */
async function listVehicles(user, orgId, { branchId = null, now = Date.now() } = {}) {
  const { membership, org } = await access(user, orgId, "fleet.view", branchId);
  const filter = { organizationId: org._id, retiredAt: null };
  if (branchId) filter.branchId = branchId;
  else if ((membership.branchIds || []).length) filter.branchId = { $in: membership.branchIds };
  const rows = await Vehicle.find(filter).sort({ branchId: 1, plate: 1 }).lean();
  const today = v.pktToday(now);
  const { list, nameOf } = await branchNames(org._id);
  const active = org.status === "verified";
  const canManage = members.roleCan(membership.role, "fleet.manage") && active;
  const canDispatch = members.roleCan(membership.role, "dispatch.manage") && active;
  const counts = {};
  for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
  return {
    vehicles: rows.map((r) => vehicleView(r, { today, branchName: nameOf(r.branchId) })),
    counts,
    canManage,
    canSetStatus: canManage || canDispatch,
    stations: list.filter((b) => b.status === "active" && members.coversBranch(membership, b._id)).map((b) => ({ id: String(b._id), name: b.name, isMain: !!b.isMain })),
    options: { kinds: Vehicle.KINDS, equipment: Vehicle.EQUIPMENT },
  };
}

async function loadVehicle(user, orgId, vehicleId, permission) {
  if (!isId(vehicleId)) throw new ApplicationError(404, "NOT_FOUND", "Vehicle not found.");
  const { org } = await access(user, orgId, permission);
  const veh = await Vehicle.findOne({ _id: vehicleId, organizationId: org._id, retiredAt: null }).lean();
  if (!veh) throw new ApplicationError(404, "NOT_FOUND", "Vehicle not found.");
  const ctx = await access(user, orgId, permission, veh.branchId);
  return { ...ctx, veh };
}

async function addVehicle(user, orgId, body = {}, { now = Date.now() } = {}) {
  const pre = await access(user, orgId, "fleet.manage");
  const branch = await activeBranch(pre.org, body.branchId);
  const { org } = await access(user, orgId, "fleet.manage", branch._id);
  const data = validateVehicle(body, { now });
  if (await Vehicle.exists({ plate: data.plate, retiredAt: null })) {
    throw new ApplicationError(409, "PLATE_TAKEN", "A vehicle with this number plate is already registered.", { plate: "This number plate is already registered." });
  }
  let veh;
  try {
    veh = await Vehicle.create({
      organizationId: org._id,
      branchId: branch._id,
      plate: data.plate,
      plateDisplay: data.plateDisplay,
      kind: data.kind,
      make: data.make || "",
      model: data.model || "",
      year: data.year === undefined ? null : data.year,
      equipment: data.equipment || [],
      registration: { number: data["registration.number"], expiryDate: data["registration.expiryDate"] },
      createdBy: user._id,
    });
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "PLATE_TAKEN", "A vehicle with this number plate is already registered.", { plate: "This number plate is already registered." });
    throw err;
  }
  await activity.record({ organizationId: org._id, branchId: branch._id, type: "vehicle_added", actor: user, data: { plate: veh.plateDisplay, kind: veh.kind } });
  return vehicleView(veh.toObject(), { today: v.pktToday(now), branchName: branch.name });
}

/**
 * Edits a vehicle. Changing the plate or the registration sends it back to the platform
 * check, because what was checked is no longer what is on record.
 */
async function updateVehicle(user, orgId, vehicleId, body = {}, { now = Date.now() } = {}) {
  const { org, veh } = await loadVehicle(user, orgId, vehicleId, "fleet.manage");
  const data = validateVehicle(body, { now, partial: true });
  const set = { ...data };
  if ("branchId" in body && !same(body.branchId, veh.branchId)) {
    if (veh.status === "on_trip") throw new ApplicationError(409, "ON_TRIP", "This vehicle is on a trip. Move it once the trip ends.");
    const b = await activeBranch(org, body.branchId);
    await access(user, orgId, "fleet.manage", b._id);
    set.branchId = b._id;
  }
  if (data.plate && data.plate !== veh.plate && (await Vehicle.exists({ plate: data.plate, retiredAt: null, _id: { $ne: veh._id } }))) {
    throw new ApplicationError(409, "PLATE_TAKEN", "A vehicle with this number plate is already registered.", { plate: "This number plate is already registered." });
  }
  const recheck =
    (data.plate && data.plate !== veh.plate) ||
    (data["registration.number"] && data["registration.number"] !== veh.registration.number) ||
    (data["registration.expiryDate"] && data["registration.expiryDate"] !== veh.registration.expiryDate);
  if (recheck) Object.assign(set, { "verification.status": "unverified", "verification.method": "", "verification.note": "", "verification.by": null, "verification.at": null });
  const filter = { _id: veh._id, retiredAt: null };
  if (body.revision !== undefined && body.revision !== null && body.revision !== "") filter.revision = Number(body.revision);
  let next;
  try {
    next = await Vehicle.findOneAndUpdate(filter, { $set: set, $inc: { revision: 1 } }, { new: true }).lean();
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "PLATE_TAKEN", "A vehicle with this number plate is already registered.", { plate: "This number plate is already registered." });
    throw err;
  }
  if (!next) throw new ApplicationError(409, "STALE", "This vehicle changed. Reload it.");
  await activity.record({ organizationId: org._id, branchId: next.branchId, type: "vehicle_updated", actor: user, data: { plate: next.plateDisplay, recheck: !!recheck } });
  const { nameOf } = await branchNames(org._id);
  return vehicleView(next, { today: v.pktToday(now), branchName: nameOf(next.branchId) });
}

/** Available, off duty or in maintenance. Never on a trip, and not while on one. */
async function setVehicleStatus(user, orgId, vehicleId, body = {}, { now = Date.now() } = {}) {
  const status = String(body.status || "");
  if (!SETTABLE_STATUSES.includes(status)) throw new ApplicationError(400, "VALIDATION_FAILED", "Choose available, off duty or maintenance.", { status: "Choose a status." });
  if (!isId(vehicleId)) throw new ApplicationError(404, "NOT_FOUND", "Vehicle not found.");
  const pre = await access(user, orgId, "fleet.view");
  const can = members.roleCan(pre.membership.role, "fleet.manage") ? "fleet.manage" : "dispatch.manage";
  const { org, veh } = await loadVehicle(user, orgId, vehicleId, can);
  if (veh.status === status) return vehicleView(veh, { today: v.pktToday(now) });
  const next = await Vehicle.findOneAndUpdate(
    { _id: veh._id, status: { $in: SETTABLE_STATUSES }, retiredAt: null },
    { $set: { status }, $inc: { revision: 1 } },
    { new: true },
  ).lean();
  if (!next) throw new ApplicationError(409, "ON_TRIP", "This vehicle is on a trip. Its status changes when the trip ends.");
  await activity.record({ organizationId: org._id, branchId: next.branchId, type: "vehicle_status", actor: user, data: { plate: next.plateDisplay, status } });
  return vehicleView(next, { today: v.pktToday(now) });
}

async function retireVehicle(user, orgId, vehicleId, body = {}, { now = Date.now() } = {}) {
  const { org, veh } = await loadVehicle(user, orgId, vehicleId, "fleet.manage");
  const next = await Vehicle.findOneAndUpdate(
    { _id: veh._id, status: { $ne: "on_trip" }, retiredAt: null },
    { $set: { retiredAt: new Date(now), status: "off_duty" }, $inc: { revision: 1 } },
    { new: true },
  ).lean();
  if (!next) throw new ApplicationError(409, "ON_TRIP", "This vehicle is on a trip. Remove it once the trip ends.");
  await activity.record({ organizationId: org._id, branchId: next.branchId, type: "vehicle_removed", actor: user, data: { plate: next.plateDisplay, reason: str(body.reason).slice(0, 200) } });
  return { ok: true };
}

/** Drivers of the organization (within the member's stations). */
async function listDrivers(user, orgId, { now = Date.now() } = {}) {
  const { membership, org } = await access(user, orgId, "fleet.view");
  const ms = await Membership.find({ organizationId: org._id, status: "active", role: "driver" }).lean();
  const mine = (membership.branchIds || []).length
    ? ms.filter((m) => !(m.branchIds || []).length || m.branchIds.some((b) => members.coversBranch(membership, b)))
    : ms;
  const users = await User.find({ _id: { $in: mine.map((m) => m.userId) } }).select("name phone").lean();
  const today = v.pktToday(now);
  const canManage = members.roleCan(membership.role, "fleet.manage") && org.status === "verified";
  const isDriver = membership.role === "driver";
  return {
    // Drivers see each other (to know who is on duty) but not each other's phone.
    drivers: mine
      .map((m) => driverView(m, users.find((u) => same(u._id, m.userId)), { today, canManage: canManage || same(m.userId, user._id) }))
      .map((d) => (isDriver && d.userId !== String(user._id) ? { ...d, phone: "" } : d)),
    canManage,
    canSetDuty: canManage || members.roleCan(membership.role, "dispatch.manage"),
    you: isDriver ? String(user._id) : null,
  };
}

async function loadDriver(org, userId) {
  if (!isId(userId)) throw new ApplicationError(404, "NOT_FOUND", "Driver not found.");
  const m = await Membership.findOne({ organizationId: org._id, userId, status: "active", role: "driver" }).lean();
  if (!m) throw new ApplicationError(404, "NOT_FOUND", "Driver not found.");
  return m;
}

/** The owner or a manager records a driver's licence after seeing it. */
async function setDriverLicence(user, orgId, driverUserId, body = {}, { now = Date.now() } = {}) {
  const { membership, org } = await access(user, orgId, "fleet.manage");
  const m = await loadDriver(org, driverUserId);
  if ((m.branchIds || []).length && !m.branchIds.some((b) => members.coversBranch(membership, b))) {
    throw new ApplicationError(403, "NOT_YOUR_BRANCH", "This driver works at another station.");
  }
  const errors = {};
  const number = str(body.licenceNumber).toUpperCase();
  if (number.length < 4 || number.length > 30 || !/^[A-Z0-9][A-Z0-9 /\-]*$/.test(number)) errors.licenceNumber = "Enter the driving licence number.";
  const expiry = v.parseDay(body.licenceExpiry);
  if (!expiry) errors.licenceExpiry = "Enter the licence expiry date.";
  else if (expiry <= v.pktToday(now)) errors.licenceExpiry = "This licence has expired.";
  if (body.seenOriginal !== true) errors.seenOriginal = "Confirm you have seen the original licence.";
  if (Object.keys(errors).length) throw new ApplicationError(400, "VALIDATION_FAILED", "Check the highlighted fields.", errors);
  await Membership.updateOne(
    { _id: m._id },
    { $set: { "driver.licenceNumber": number, "driver.licenceExpiry": expiry, "driver.checkedBy": user._id, "driver.checkedAt": new Date(now) } },
  );
  await activity.record({ organizationId: org._id, type: "driver_licence_recorded", actor: user, data: { expiryDate: expiry } });
  const u = await User.findById(m.userId).select("name phone").lean();
  return driverView(await Membership.findById(m._id).lean(), u, { today: v.pktToday(now), canManage: true });
}

/** A driver goes on or off duty (themselves, or a dispatcher or manager for them). */
async function setDuty(user, orgId, driverUserId, body = {}, { now = Date.now() } = {}) {
  const onDuty = body.onDuty === true;
  const self = same(driverUserId, user._id);
  const { membership, org } = await access(user, orgId, self ? "trips.drive" : "fleet.view");
  if (!self && !members.roleCan(membership.role, "fleet.manage") && !members.roleCan(membership.role, "dispatch.manage")) {
    throw new ApplicationError(403, "NOT_ALLOWED", "Your role doesn't allow this. Ask the owner or a manager.");
  }
  if (org.status !== "verified") throw new ApplicationError(423, "ORGANIZATION_SUSPENDED", "This organization is suspended.");
  const m = await loadDriver(org, driverUserId);
  if (onDuty) {
    const block = driverBlock({ ...m, driver: { ...(m.driver || {}), onDuty: true, currentTripId: null } }, v.pktToday(now));
    if (block === "NO_LICENCE") throw new ApplicationError(409, "NO_LICENCE", "The owner or a manager has to record the driving licence first.");
    if (block === "LICENCE_EXPIRED") throw new ApplicationError(409, "LICENCE_EXPIRED", "The driving licence has expired.");
  } else if (m.driver && m.driver.currentTripId) {
    throw new ApplicationError(409, "ON_TRIP", "Finish the current trip first.");
  }
  await Membership.updateOne({ _id: m._id }, { $set: { "driver.onDuty": onDuty, "driver.onDutySince": onDuty ? new Date(now) : null } });
  await activity.record({ organizationId: org._id, type: onDuty ? "driver_on_duty" : "driver_off_duty", actor: user, data: { self } });
  const u = await User.findById(m.userId).select("name phone").lean();
  return driverView(await Membership.findById(m._id).lean(), u, { today: v.pktToday(now), canManage: true });
}

// ---- Platform check of a vehicle (admin) ----

/** Vehicles waiting for the platform check, oldest first. */
async function vehiclesToCheck({ status = "unverified", limit = 50 } = {}) {
  const Organization = require("../../models/organizationModel");
  const filter = { retiredAt: null, "verification.status": Vehicle.VERIFICATION.includes(status) ? status : "unverified" };
  const rows = await Vehicle.find(filter).sort({ createdAt: 1 }).limit(Math.min(200, Number(limit) || 50)).lean();
  const orgs = await Organization.find({ _id: { $in: rows.map((r) => r.organizationId) } }).select("legalName tradingName status").lean();
  const branches = await Branch.find({ _id: { $in: rows.map((r) => r.branchId) } }).select("name address.city").lean();
  const today = v.pktToday();
  return rows.map((r) => {
    const o = orgs.find((x) => same(x._id, r.organizationId)) || {};
    const b = branches.find((x) => same(x._id, r.branchId)) || {};
    return {
      ...vehicleView(r, { today, branchName: b.name || "" }),
      city: (b.address && b.address.city) || "",
      organization: { id: String(r.organizationId), name: o.tradingName || o.legalName || "", status: o.status || "" },
      addedAt: r.createdAt,
    };
  });
}

/**
 * The platform confirms (or rejects) a vehicle's Rescue 1122 registration after checking
 * it with Rescue 1122. `admin` is the reviewer; the caller writes the audit entry.
 */
async function verifyVehicle(admin, vehicleId, body = {}, { now = Date.now(), notify = null } = {}) {
  if (!isId(vehicleId)) throw new ApplicationError(404, "NOT_FOUND", "Vehicle not found.");
  const result = String(body.result || "");
  const method = String(body.method || "");
  const note = str(body.note).slice(0, 300);
  const fields = {};
  if (!["verified", "rejected"].includes(result)) fields.result = "Choose verified or rejected.";
  if (result === "verified" && !VERIFY_METHODS.includes(method)) fields.method = "Say how the registration was confirmed with Rescue 1122.";
  if (result === "rejected" && note.length < 5) fields.note = "Say why, so the service can fix it.";
  if (Object.keys(fields).length) throw new ApplicationError(400, "VALIDATION_FAILED", "Check the highlighted fields.", fields);
  const veh = await Vehicle.findOne({ _id: vehicleId, retiredAt: null }).lean();
  if (!veh) throw new ApplicationError(404, "NOT_FOUND", "Vehicle not found.");
  const filter = { _id: veh._id, retiredAt: null };
  if (body.revision !== undefined && body.revision !== null && body.revision !== "") filter.revision = Number(body.revision);
  const next = await Vehicle.findOneAndUpdate(
    filter,
    { $set: { "verification.status": result, "verification.method": method, "verification.note": note, "verification.by": admin._id, "verification.at": new Date(now) }, $inc: { revision: 1 } },
    { new: true },
  ).lean();
  if (!next) throw new ApplicationError(409, "STALE", "This vehicle changed. Reload it.");
  await activity.record({ organizationId: next.organizationId, branchId: next.branchId, type: result === "verified" ? "vehicle_verified" : "vehicle_rejected", actor: admin, actorType: "admin", data: { plate: next.plateDisplay, note: result === "rejected" ? note : "" } });
  const managers = await Membership.find({ organizationId: next.organizationId, status: "active", role: { $in: ["owner", "manager"] } }).select("userId").lean();
  const send = notify || require("./trips").notifyAny;
  for (const m of managers) {
    await send({
      userId: m.userId,
      title: result === "verified" ? "Ambulance checked" : "Ambulance registration not confirmed",
      message: result === "verified" ? `${next.plateDisplay} can now be sent on trips.` : `${next.plateDisplay}: ${note}`,
      link: `/organization/fleet/${next.organizationId}`,
      category: "account",
      data: { organizationId: String(next.organizationId), vehicleId: String(next._id) },
    });
  }
  return vehicleView(next, { today: v.pktToday(now) });
}

/** Counts for the dashboard and oversight: by status, and what needs attention. */
async function fleetSummary(orgId, branchIds = null, { now = Date.now() } = {}) {
  const filter = { organizationId: orgId, retiredAt: null };
  if (branchIds && branchIds.length) filter.branchId = { $in: branchIds };
  const rows = await Vehicle.find(filter).select("branchId status verification registration plateDisplay").lean();
  const today = v.pktToday(now);
  const byStatus = {};
  for (const r of rows) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
  const ms = await Membership.find({ organizationId: orgId, status: "active", role: "driver" }).select("driver branchIds").lean();
  const drivers = branchIds && branchIds.length ? ms.filter((m) => !(m.branchIds || []).length || m.branchIds.some((b) => branchIds.some((x) => same(x, b)))) : ms;
  return {
    vehicles: rows.length,
    byStatus,
    ready: rows.filter((r) => !dispatchBlock(r, today)).length,
    unchecked: rows.filter((r) => r.verification.status === "unverified").length,
    rejected: rows.filter((r) => r.verification.status === "rejected").map((r) => r.plateDisplay),
    registrationExpired: rows.filter((r) => r.registration.expiryDate <= today).map((r) => r.plateDisplay),
    registrationExpiring: rows.filter((r) => r.registration.expiryDate > today && daysBetween(today, r.registration.expiryDate) <= WARNING_DAYS).map((r) => r.plateDisplay),
    drivers: drivers.length,
    driversOnDuty: drivers.filter((m) => m.driver && m.driver.onDuty).length,
    driversWithoutLicence: drivers.filter((m) => !m.driver || !m.driver.licenceNumber).length,
    licencesExpired: drivers.filter((m) => m.driver && m.driver.licenceExpiry && m.driver.licenceExpiry <= today).length,
  };
}

module.exports = {
  VERIFY_METHODS,
  SETTABLE_STATUSES,
  dispatchBlock,
  driverBlock,
  vehicleView,
  validateVehicle,
  plateOf,
  access,
  listVehicles,
  addVehicle,
  updateVehicle,
  setVehicleStatus,
  retireVehicle,
  listDrivers,
  setDriverLicence,
  setDuty,
  vehiclesToCheck,
  verifyVehicle,
  fleetSummary,
};
