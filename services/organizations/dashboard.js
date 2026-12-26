// The provider dashboard of a verified organization (F3): one call that tells a member
// where their organization stands and what needs attention, limited to what their role
// may see and the branches they work at.
const Branch = require("../../models/organizationBranchModel");
const Membership = require("../../models/organizationMembershipModel");
const Request = require("../../models/organizationRequestModel");
const BloodBank = require("../../models/bankModel");
const Reservation = require("../../models/reservationModel");
const members = require("./members");
const activity = require("./activity");
const v = require("./validation");
const { isPublicListing, listingModelFor } = require("./listing");

const GROUPS = ["O+", "O-", "A+", "A-", "B+", "B-", "AB+", "AB-"];
const DAY = 24 * 3600 * 1000;
// Thresholds for the attention list.
const LIMITS = Object.freeze({
  licenceCriticalDays: 14,
  licenceWarningDays: 60,
  reservationWaitMinutes: 120,
  stockStaleDays: 3,
});

function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / DAY);
}

/** Start of today in Pakistan time, as a Date. */
function pktMidnight(now) {
  return new Date(Date.parse(`${v.pktToday(now)}T00:00:00+05:00`));
}

function stockView(listing) {
  const levels = new Map((listing && listing.stock ? listing.stock : []).map((s) => [s.bloodGroup, s.level]));
  return GROUPS.map((g) => ({ bloodGroup: g, level: levels.get(g) || "none" }));
}

/**
 * The dashboard for `user` in `orgId`. `branchId` narrows reservations, stock and the feed
 * to one branch; without it the member sees every branch they work at.
 */
async function overview(user, orgId, { branchId = null, now = Date.now() } = {}) {
  const { membership, org } = await members.requireOrgPermission(user._id, orgId, "org.view");
  const role = members.roleAt(membership, branchId) || membership.role;
  const can = (p) => members.roleCan(role, p, org.type);
  const today = v.pktToday(now);

  const allBranches = await Branch.find({ organizationId: org._id, status: { $in: ["active", "under_review"] } })
    .sort({ isMain: -1, createdAt: 1 })
    .lean();
  const myBranches = allBranches.filter((b) => members.coversBranch(membership, b._id));
  if (branchId && !myBranches.some((b) => String(b._id) === String(branchId))) {
    throw new (require("./applications").ApplicationError)(403, "NOT_YOUR_BRANCH", "You don't work at this branch.");
  }
  const scope = branchId ? myBranches.filter((b) => String(b._id) === String(branchId)) : myBranches;
  const scopeIds = scope.map((b) => b._id);
  const listings = await listingModelFor(org.type).find({ organizationId: org._id, branchId: { $in: myBranches.map((b) => b._id) } })
    .select("branchId stock stockUpdatedAt createdAt isVerified isSuspended organizationId")
    .lean();
  const listingOf = (b) => listings.find((l) => String(l.branchId) === String(b._id)) || null;
  const expiring = can("inventory.view") ? await require("../bloodBank/levels").expiringByBranch(myBranches.map((b) => b._id), now) : new Map();

  const branches = myBranches.map((b) => {
    const l = listingOf(b);
    return {
      id: String(b._id),
      name: b.name,
      city: b.address.city,
      isMain: !!b.isMain,
      status: b.status,
      licence: { number: b.licence.number, expiryDate: b.licence.expiryDate, daysLeft: daysBetween(today, b.licence.expiryDate) },
      listed: !!(l && isPublicListing(l)),
      listingId: l ? String(l._id) : null,
      stock: can("inventory.view") ? stockView(l) : null,
      stockUpdatedAt: l ? l.stockUpdatedAt || null : null,
      expiringUnits: can("inventory.view") ? expiring.get(String(b._id)) || 0 : null,
    };
  });

  // Reservations, for roles that see them.
  let reservations = null;
  if (can("reservations.view")) {
    const bankIds = listings.filter((l) => scopeIds.some((id) => String(id) === String(l.branchId))).map((l) => l._id);
    const since = pktMidnight(now);
    const [pending, confirmedToday, declinedToday, oldest, recent] = await Promise.all([
      Reservation.countDocuments({ bankId: { $in: bankIds }, status: "pending" }),
      Reservation.countDocuments({ bankId: { $in: bankIds }, status: "confirmed", respondedAt: { $gte: since } }),
      Reservation.countDocuments({ bankId: { $in: bankIds }, status: "declined", respondedAt: { $gte: since } }),
      Reservation.findOne({ bankId: { $in: bankIds }, status: "pending" }).sort({ createdAt: 1 }).select("createdAt").lean(),
      Reservation.find({ bankId: { $in: bankIds }, status: "pending" }).sort({ createdAt: 1 }).limit(5).lean(),
    ]);
    const branchOfBank = (bankId) => {
      const l = listings.find((x) => String(x._id) === String(bankId));
      return l ? String(l.branchId) : null;
    };
    reservations = {
      pending,
      confirmedToday,
      declinedToday,
      oldestPendingAt: oldest ? oldest.createdAt : null,
      waiting: recent.map((r) => ({
        id: String(r._id),
        bloodGroup: r.bloodGroup,
        units: r.units,
        requesterName: r.requesterName || "",
        branchId: branchOfBank(r.bankId),
        createdAt: r.createdAt,
      })),
    };
  }

  // Ambulance services: fleet readiness and requests waiting for an answer.
  let fleet = null;
  let trips = null;
  if (can("fleet.view")) {
    const scopeOrNull = (membership.branchIds || []).length || branchId ? scopeIds : null;
    fleet = await require("./fleet").fleetSummary(org._id, scopeOrNull, { now });
  }
  if (can("dispatch.view")) {
    const Trip = require("../../models/ambulanceTripModel");
    const tf = { organizationId: org._id, branchId: { $in: scopeIds } };
    await require("./trips").expireDue({ now, organizationId: org._id });
    const since = pktMidnight(now);
    const [waiting, underWay, completedToday, missedToday, oldest] = await Promise.all([
      Trip.countDocuments({ ...tf, status: "requested" }),
      Trip.countDocuments({ ...tf, status: { $in: ["assigned", "en_route", "at_pickup", "transporting"] } }),
      Trip.countDocuments({ ...tf, status: "completed", endedAt: { $gte: since } }),
      Trip.countDocuments({ ...tf, status: { $in: ["expired", "declined"] }, endedAt: { $gte: since } }),
      Trip.findOne({ ...tf, status: "requested" }).sort({ createdAt: 1 }).select("createdAt").lean(),
    ]);
    trips = { waiting, underWay, completedToday, missedToday, oldestWaitingAt: oldest ? oldest.createdAt : null };
  }

  // Hospitals: departments, services, beds and patient requests.
  let hospital = null;
  let careRequests = null;
  if (can("departments.view")) {
    const scopeOrNull = (membership.branchIds || []).length || branchId ? scopeIds : null;
    hospital = await require("./hospitalCare").careSummary(org._id, scopeOrNull, { now });
  }
  if (can("intake.view")) {
    const scopeOrNull = (membership.branchIds || []).length || branchId ? scopeIds : null;
    await require("./careRequests").expireDue({ now, organizationId: org._id });
    careRequests = await require("./careRequests").summary(org._id, scopeOrNull, { now });
  }

  const [teamRows, openRequests, feed] = await Promise.all([
    Membership.aggregate([{ $match: { organizationId: org._id, status: "active" } }, { $group: { _id: "$role", n: { $sum: 1 } } }]),
    Request.find({ organizationId: org._id, open: true }).select("type status").lean(),
    activity.list(org._id, { branchIds: membership.branchIds && membership.branchIds.length ? membership.branchIds : null, limit: 8 }),
  ]);
  const byRole = Object.fromEntries(teamRows.map((r) => [r._id, r.n]));
  const team = { total: teamRows.reduce((a, r) => a + r.n, 0), byRole };

  return {
    organization: {
      id: String(org._id),
      type: org.type,
      name: org.tradingName || org.legalName,
      legalName: org.legalName,
      status: org.status,
      standing: (await require("./standing").standingsOf([org], now)).get(String(org._id)),
      suspension: org.status === "suspended" ? { reason: org.suspension.reason, code: org.suspension.code, at: org.suspension.at } : null,
      verifiedAt: org.verifiedAt || null,
    },
    you: { role, permissions: members.permissionsOf(role, org.type), branchIds: (membership.branchIds || []).map(String), branchRoles: (membership.branchRoles || []).map((r) => ({ branchId: String(r.branchId), role: r.role })) },
    branchId: branchId ? String(branchId) : null,
    branches,
    reservations,
    fleet,
    trips,
    hospital,
    careRequests,
    team,
    requests: openRequests.map((r) => ({ id: String(r._id), type: r.type, status: r.status })),
    alerts: alertsFor({ org, role, branches: branchId ? branches.filter((b) => b.id === String(branchId)) : branches, reservations, fleet, trips, hospital, careRequests, openRequests, team, now }),
    activity: feed.items,
    generatedAt: new Date(now),
  };
}

/**
 * What needs attention, most urgent first. Each alert has a code the app turns into text
 * and an action, and the branch it concerns when there is one.
 */
function alertsFor({ org, role, branches, reservations, fleet = null, trips = null, hospital = null, careRequests = null, openRequests, team, now }) {
  const out = [];
  const can = (p) => members.roleCan(role, p, org.type);
  if (org.status === "suspended") out.push({ code: "SUSPENDED", severity: "critical", data: { reason: org.suspension.code || "admin" } });
  const renewalOpen = openRequests.some((r) => r.type === "licence_renewal");
  for (const b of branches) {
    const d = b.licence.daysLeft;
    if (d < 0) out.push({ code: "LICENCE_EXPIRED", severity: "critical", branchId: b.id, data: { expiryDate: b.licence.expiryDate, renewalOpen } });
    else if (d <= LIMITS.licenceCriticalDays) out.push({ code: "LICENCE_EXPIRING", severity: "critical", branchId: b.id, data: { days: d, renewalOpen } });
    else if (d <= LIMITS.licenceWarningDays) out.push({ code: "LICENCE_EXPIRING", severity: "warning", branchId: b.id, data: { days: d, renewalOpen } });
  }
  const draft = openRequests.find((r) => r.type === "licence_renewal" && r.status === "draft");
  if (draft && can("licence.renew")) out.push({ code: "RENEWAL_NOT_SENT", severity: "warning", data: { requestId: String(draft._id) } });
  if (reservations && reservations.oldestPendingAt) {
    const mins = Math.floor((now - new Date(reservations.oldestPendingAt).getTime()) / 60000);
    if (mins >= LIMITS.reservationWaitMinutes) out.push({ code: "RESERVATIONS_WAITING", severity: "critical", data: { count: reservations.pending, minutes: mins } });
    else if (reservations.pending > 0) out.push({ code: "RESERVATIONS_PENDING", severity: "warning", data: { count: reservations.pending } });
  }
  if (can("inventory.view") && org.status === "verified") {
    for (const b of branches) {
      if (!b.stock) continue;
      const at = b.stockUpdatedAt ? new Date(b.stockUpdatedAt).getTime() : null;
      if (!at) out.push({ code: "STOCK_NEVER_SET", severity: "warning", branchId: b.id, data: {} });
      else if (now - at > LIMITS.stockStaleDays * DAY) out.push({ code: "STOCK_STALE", severity: "warning", branchId: b.id, data: { days: Math.floor((now - at) / DAY) } });
      const empty = b.stock.filter((s) => s.level === "none").map((s) => s.bloodGroup);
      const low = b.stock.filter((s) => s.level === "low").map((s) => s.bloodGroup);
      if (b.expiringUnits > 0) out.push({ code: "STOCK_EXPIRING", severity: "warning", branchId: b.id, data: { units: b.expiringUnits } });
      if (at && (empty.length || low.length)) out.push({ code: "STOCK_LOW", severity: "info", branchId: b.id, data: { empty, low } });
    }
  }
  if (trips && trips.waiting > 0) out.push({ code: "TRIPS_WAITING", severity: "critical", data: { count: trips.waiting } });
  if (careRequests && careRequests.waiting > 0) {
    out.push({ code: "CARE_REQUESTS_WAITING", severity: careRequests.waitingBeds > 0 ? "critical" : "warning", data: { count: careRequests.waiting, beds: careRequests.waitingBeds } });
  }
  if (hospital && org.status === "verified") {
    if (hospital.branchesWithoutDepartments > 0 && can("departments.manage")) out.push({ code: "NO_DEPARTMENTS", severity: "warning", data: { count: hospital.branchesWithoutDepartments } });
    else if (hospital.departments > 0 && hospital.services === 0 && can("departments.manage")) out.push({ code: "NO_SERVICES", severity: "warning", data: {} });
    if (hospital.bedsNotReported > 0 && can("availability.update")) out.push({ code: "BEDS_NOT_REPORTED", severity: "warning", data: { count: hospital.bedsNotReported } });
    if (hospital.bedsStale > 0 && can("availability.update")) out.push({ code: "BEDS_STALE", severity: "warning", data: { count: hospital.bedsStale, hours: require("./hospitalCare").LIMITS.staleHours } });
    if (hospital.services > 0 && hospital.accepting === 0) out.push({ code: "NO_SERVICE_ACCEPTING", severity: "info", data: {} });
  }
  if (fleet && org.status === "verified") {
    if (fleet.vehicles === 0 && can("fleet.manage")) out.push({ code: "NO_VEHICLES", severity: "warning", data: {} });
    if (fleet.registrationExpired.length) out.push({ code: "VEHICLE_REGISTRATION_EXPIRED", severity: "critical", data: { plates: fleet.registrationExpired } });
    if (fleet.rejected.length) out.push({ code: "VEHICLE_REJECTED", severity: "warning", data: { plates: fleet.rejected } });
    if (fleet.registrationExpiring.length) out.push({ code: "VEHICLE_REGISTRATION_EXPIRING", severity: "warning", data: { plates: fleet.registrationExpiring } });
    if (fleet.unchecked > 0) out.push({ code: "VEHICLES_UNCHECKED", severity: "info", data: { count: fleet.unchecked } });
    if (fleet.vehicles > 0 && fleet.ready === 0 && fleet.byStatus.on_trip !== fleet.vehicles) out.push({ code: "NO_VEHICLE_READY", severity: "warning", data: {} });
    if (fleet.drivers === 0 && can("staff.manage")) out.push({ code: "NO_DRIVERS", severity: "warning", data: {} });
    else if (fleet.driversWithoutLicence > 0 && can("fleet.manage")) out.push({ code: "DRIVER_LICENCE_MISSING", severity: "warning", data: { count: fleet.driversWithoutLicence } });
    if (fleet.licencesExpired > 0 && can("fleet.manage")) out.push({ code: "DRIVER_LICENCE_EXPIRED", severity: "critical", data: { count: fleet.licencesExpired } });
    if (fleet.drivers > 0 && fleet.driversOnDuty === 0) out.push({ code: "NO_DRIVER_ON_DUTY", severity: "warning", data: {} });
  }
  if (role === "owner" && team.total <= 1 && org.status === "verified") out.push({ code: "NO_TEAM", severity: "info", data: {} });
  const rank = { critical: 0, warning: 1, info: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

async function activityFeed(user, orgId, { before = null, limit = 20 } = {}) {
  const { membership, org } = await members.requireOrgPermission(user._id, orgId, "org.view");
  return activity.list(org._id, {
    branchIds: membership.branchIds && membership.branchIds.length ? membership.branchIds : null,
    before,
    limit,
  });
}

module.exports = { overview, activityFeed, alertsFor, LIMITS, GROUPS };
