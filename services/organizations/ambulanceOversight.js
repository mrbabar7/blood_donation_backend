// Platform oversight of verified ambulance services: standing, stations, licences, fleet
// readiness, drivers, and how emergency requests are answered; the platform check of each
// vehicle's Rescue 1122 registration; and a list of requests across services.
// Admins never see requesters' phone numbers or pickup addresses here: the trip list
// shows timings, statuses and the condition only. Opening a service's page and every
// vehicle decision are written to the admin audit log.
const mongoose = require("mongoose");
const Organization = require("../../models/organizationModel");
const Branch = require("../../models/organizationBranchModel");
const Membership = require("../../models/organizationMembershipModel");
const Request = require("../../models/organizationRequestModel");
const Ambulance = require("../../models/ambulanceModel");
const Vehicle = require("../../models/ambulanceVehicleModel");
const Trip = require("../../models/ambulanceTripModel");
const User = require("../../models/userMode");
const fleet = require("./fleet");
const activity = require("./activity");
const v = require("./validation");
const { ApplicationError } = require("./applications");
const { isPublicBloodBank: isPublicListing } = require("./listing");

const DAY = 24 * 3600 * 1000;
const LIMITS = Object.freeze({ licenceSoonDays: 30, windowDays: 30, slowAnswerMinutes: 5, missedShare: 0.3, missedMin: 3 });
const isId = (x) => mongoose.isValidObjectId(x);
const same = (a, b) => String(a) === String(b);
const daysBetween = (fromIso, toIso) => Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / DAY);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

let audit = (entry) => require("../../controllers/admin/auditLogController").writeAuditLog(entry);
function setAuditWriter(fn) {
  audit = fn;
}
async function auditLog(admin, action) {
  try {
    await audit({ actorId: admin._id, actorName: admin.name || admin.email || "Admin", action, category: "verification" });
  } catch (err) {
    console.error("audit log failed:", err.message);
  }
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

/** Request figures for the last 30 days, per organization. */
async function tripStats(orgIds, { now = Date.now() } = {}) {
  const since = new Date(now - LIMITS.windowDays * DAY);
  const rows = await Trip.find({ organizationId: { $in: orgIds }, createdAt: { $gte: since } }).select("organizationId status open createdAt answeredAt").lean();
  const out = new Map();
  for (const id of orgIds) {
    const mine = rows.filter((t) => same(t.organizationId, id));
    const answered = mine.filter((t) => t.answeredAt).map((t) => Math.max(0, Math.round((new Date(t.answeredAt) - new Date(t.createdAt)) / 60000)));
    const by = (s) => mine.filter((t) => t.status === s).length;
    out.set(String(id), {
      requests: mine.length,
      completed: by("completed"),
      declined: by("declined"),
      expired: by("expired"),
      cancelled: by("cancelled"),
      open: mine.filter((t) => t.open).length,
      waiting: by("requested"),
      medianAnswerMinutes: median(answered),
    });
  }
  return out;
}

async function factsFor(orgIds, { now = Date.now() } = {}) {
  const today = v.pktToday(now);
  const [branches, listings, teams, stats] = await Promise.all([
    Branch.find({ organizationId: { $in: orgIds }, status: { $in: ["active", "under_review"] } }).select("organizationId licence.expiryDate").lean(),
    Ambulance.find({ organizationId: { $in: orgIds } }).select("organizationId isVerified isSuspended").lean(),
    Membership.aggregate([{ $match: { organizationId: { $in: orgIds }, status: "active" } }, { $group: { _id: "$organizationId", n: { $sum: 1 } } }]),
    tripStats(orgIds, { now }),
  ]);
  const out = new Map();
  for (const id of orgIds) {
    const key = String(id);
    const bs = branches.filter((b) => same(b.organizationId, key));
    const days = bs.map((b) => daysBetween(today, b.licence.expiryDate)).filter(Number.isFinite);
    out.set(key, {
      stations: bs.length,
      listed: listings.filter((l) => same(l.organizationId, key) && isPublicListing(l)).length,
      team: (teams.find((m) => same(m._id, key)) || {}).n || 0,
      licenceDaysLeft: days.length ? Math.min(...days) : null,
      fleet: await fleet.fleetSummary(id, null, { now }),
      trips: stats.get(key),
    });
  }
  return out;
}

function flagsFrom(org, f) {
  const flags = [];
  if (org.status === "suspended") flags.push({ code: "SUSPENDED", severity: "critical", data: { reason: org.suspension.code || "admin" } });
  if (f.licenceDaysLeft !== null && f.licenceDaysLeft < 0) flags.push({ code: "LICENCE_EXPIRED", severity: "critical", data: {} });
  else if (f.licenceDaysLeft !== null && f.licenceDaysLeft <= LIMITS.licenceSoonDays) flags.push({ code: "LICENCE_EXPIRING", severity: "warning", data: { days: f.licenceDaysLeft } });
  const missed = f.trips.expired + f.trips.declined;
  if (missed >= LIMITS.missedMin && missed / Math.max(1, f.trips.requests) >= LIMITS.missedShare) {
    flags.push({ code: "MISSED_REQUESTS", severity: "critical", data: { missed, requests: f.trips.requests } });
  }
  if (f.trips.medianAnswerMinutes !== null && f.trips.medianAnswerMinutes > LIMITS.slowAnswerMinutes) flags.push({ code: "SLOW_ANSWERS", severity: "warning", data: { minutes: f.trips.medianAnswerMinutes } });
  if (f.fleet.registrationExpired.length) flags.push({ code: "VEHICLE_REGISTRATION_EXPIRED", severity: "warning", data: { count: f.fleet.registrationExpired.length } });
  if (f.fleet.unchecked > 0) flags.push({ code: "VEHICLES_UNCHECKED", severity: "warning", data: { count: f.fleet.unchecked } });
  if (org.status === "verified" && f.fleet.ready === 0) flags.push({ code: "NO_VEHICLE_READY", severity: "warning", data: {} });
  if (f.fleet.licencesExpired > 0) flags.push({ code: "DRIVER_LICENCE_EXPIRED", severity: "warning", data: { count: f.fleet.licencesExpired } });
  if (org.status === "verified" && f.listed < f.stations) flags.push({ code: "BRANCH_HIDDEN", severity: "info", data: { hidden: f.stations - f.listed } });
  return flags;
}

/** Verified and suspended ambulance services with what needs attention, most urgent first. */
async function list({ status = "all", q = "", flag = "", page = 1, now = Date.now() } = {}) {
  const filter = { type: "ambulance", status: { $in: ["verified", "suspended"] } };
  if (status === "verified" || status === "suspended") filter.status = status;
  const search = String(q || "").trim().slice(0, 80);
  if (search) {
    const re = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ legalName: re }, { tradingName: re }, { registrationNumber: re }];
  }
  const orgs = await Organization.find(filter).sort({ verifiedAt: -1 }).limit(1000).lean();
  const facts = await factsFor(orgs.map((o) => o._id), { now });
  const rank = { critical: 0, warning: 1, info: 2 };
  let rows = orgs.map((o) => {
    const f = facts.get(String(o._id));
    const flags = flagsFrom(o, f);
    return {
      id: String(o._id),
      applicationId: String(o.applicationId),
      name: o.tradingName || o.legalName,
      legalName: o.legalName,
      province: o.province,
      status: o.status,
      verifiedAt: o.verifiedAt,
      stations: f.stations,
      listed: f.listed,
      team: f.team,
      licenceDaysLeft: f.licenceDaysLeft,
      vehicles: f.fleet.vehicles,
      ready: f.fleet.ready,
      unchecked: f.fleet.unchecked,
      drivers: f.fleet.drivers,
      driversOnDuty: f.fleet.driversOnDuty,
      trips: f.trips,
      flags,
      worst: flags.length ? Math.min(...flags.map((x) => rank[x.severity])) : 3,
    };
  });
  if (flag) rows = rows.filter((r) => r.flags.some((x) => x.code === flag));
  rows.sort((a, b) => a.worst - b.worst || String(a.name).localeCompare(String(b.name)));
  const p = Math.max(1, Number(page) || 1);
  const totals = {
    organizations: rows.length,
    suspended: rows.filter((r) => r.status === "suspended").length,
    needsAttention: rows.filter((r) => r.worst <= 1).length,
    vehiclesToCheck: await Vehicle.countDocuments({ retiredAt: null, "verification.status": "unverified" }),
    openTrips: rows.reduce((a, r) => a + r.trips.open, 0),
  };
  return { items: rows.slice((p - 1) * 50, p * 50).map(({ worst, ...r }) => r), total: rows.length, page: p, limit: 50, totals };
}

/** One ambulance service in full. */
async function detail(admin, orgId, { now = Date.now() } = {}) {
  if (!isId(orgId)) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  const org = await Organization.findOne({ _id: orgId, type: "ambulance" }).lean();
  if (!org) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  const today = v.pktToday(now);
  const [branches, listings, ms, vehicles, requests, feed, recent] = await Promise.all([
    Branch.find({ organizationId: org._id }).sort({ isMain: -1, createdAt: 1 }).lean(),
    Ambulance.find({ organizationId: org._id }).select("branchId isVerified isSuspended organizationId suspendReason").lean(),
    Membership.find({ organizationId: org._id, status: "active" }).lean(),
    Vehicle.find({ organizationId: org._id, retiredAt: null }).sort({ plate: 1 }).lean(),
    Request.find({ organizationId: org._id }).sort({ createdAt: -1 }).limit(20).select("type status open createdAt").lean(),
    activity.list(org._id, { limit: 20 }),
    Trip.find({ organizationId: org._id }).sort({ createdAt: -1 }).limit(20).lean(),
  ]);
  const users = await User.find({ _id: { $in: ms.map((m) => m.userId) } }).select("name").lean();
  const nameOf = (id) => (users.find((u) => same(u._id, id)) || {}).name || "";
  const bn = (id) => (branches.find((b) => same(b._id, id)) || {}).name || "";
  const f = (await factsFor([org._id], { now })).get(String(org._id));
  await auditLog(admin, `Opened the oversight page of the ambulance service ${org.tradingName || org.legalName}`);
  return {
    organization: {
      id: String(org._id),
      applicationId: String(org.applicationId),
      name: org.tradingName || org.legalName,
      legalName: org.legalName,
      registrationNumber: org.registrationNumber,
      province: org.province,
      status: org.status,
      suspension: org.status === "suspended" ? org.suspension : null,
      verifiedAt: org.verifiedAt,
    },
    flags: flagsFrom(org, f),
    stations: branches.map((b) => {
      const l = listings.find((x) => same(x.branchId, b._id));
      return {
        id: String(b._id),
        name: b.name,
        city: b.address.city,
        phone: b.phone,
        isMain: !!b.isMain,
        status: b.status,
        licence: { number: b.licence.number, expiryDate: b.licence.expiryDate, daysLeft: daysBetween(today, b.licence.expiryDate) },
        listed: !!(l && isPublicListing(l)),
        vehicles: vehicles.filter((x) => same(x.branchId, b._id)).length,
      };
    }),
    vehicles: vehicles.map((x) => fleet.vehicleView(x, { today, branchName: bn(x.branchId) })),
    team: ms.map((m) => ({
      name: nameOf(m.userId),
      role: m.role,
      since: m.createdAt,
      driver: m.role === "driver" ? { licenceExpiry: (m.driver && m.driver.licenceExpiry) || "", onDuty: !!(m.driver && m.driver.onDuty), block: fleet.driverBlock(m, today) } : null,
    })),
    fleet: f.fleet,
    trips: f.trips,
    recentTrips: recent.map(adminTripView(bn)),
    requests: requests.map((r) => ({ id: String(r._id), type: r.type, status: r.status, open: r.open, createdAt: r.createdAt })),
    activity: feed.items,
  };
}

/** A trip as admins see it: no phone, no names of the requester or patient, no addresses. */
const adminTripView = (bn) => (t) => ({
  id: String(t._id),
  organizationId: String(t.organizationId),
  serviceName: t.serviceName,
  station: bn ? bn(t.branchId) : "",
  status: t.status,
  condition: t.condition,
  need: t.need,
  vehicle: t.vehicleId ? t.vehicle.plate : "",
  createdAt: t.createdAt,
  answeredAt: t.answeredAt,
  endedAt: t.endedAt,
  answerMinutes: t.answeredAt ? Math.round((new Date(t.answeredAt) - new Date(t.createdAt)) / 60000) : null,
  declineReason: t.declineReason,
  cancelledBy: t.cancelledBy,
});

async function trips({ status = "", orgId = "", before = null, limit = 50 } = {}) {
  const filter = {};
  if (status === "open") filter.open = true;
  else if (Trip.STATUSES.includes(status)) filter.status = status;
  if (orgId) {
    if (!isId(orgId)) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
    filter.organizationId = orgId;
  }
  if (before && isId(before)) {
    const last = await Trip.findById(before).select("createdAt").lean();
    if (last) filter.$or = [{ createdAt: { $lt: last.createdAt } }, { createdAt: last.createdAt, _id: { $lt: last._id } }];
  }
  const n = Math.min(100, Math.max(1, Number(limit) || 50));
  const rows = await Trip.find(filter).sort({ createdAt: -1, _id: -1 }).limit(n + 1).lean();
  const branches = await Branch.find({ _id: { $in: rows.map((r) => r.branchId) } }).select("name").lean();
  const bn = (id) => (branches.find((b) => same(b._id, id)) || {}).name || "";
  return { items: rows.slice(0, n).map(adminTripView(bn)), hasMore: rows.length > n };
}

async function vehiclesToCheck({ status = "unverified" } = {}) {
  return { items: await fleet.vehiclesToCheck({ status }), methods: fleet.VERIFY_METHODS };
}

async function verifyVehicle(admin, vehicleId, body = {}, { now = Date.now() } = {}) {
  const vehicle = await fleet.verifyVehicle(admin, vehicleId, body, { now });
  await auditLog(admin, `${body.result === "verified" ? "Confirmed" : "Rejected"} the Rescue 1122 registration of ambulance ${vehicle.plate}${body.note ? `: ${String(body.note).slice(0, 200)}` : ""}`);
  return { vehicle };
}

module.exports = { LIMITS, setAuditWriter, list, detail, trips, vehiclesToCheck, verifyVehicle, flagsFrom };
