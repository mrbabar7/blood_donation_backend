// Platform oversight of verified hospitals: standing, branches and their Punjab Healthcare
// Commission licences, departments and services, how up to date bed counts are, and how
// patient requests are answered. Admins never see patients' names, phone numbers or
// notes here. Opening a hospital's page is written to the admin audit log.
const mongoose = require("mongoose");
const Organization = require("../../models/organizationModel");
const Branch = require("../../models/organizationBranchModel");
const Membership = require("../../models/organizationMembershipModel");
const Request = require("../../models/organizationRequestModel");
const Hospital = require("../../models/hospitalModel");
const Department = require("../../models/hospitalDepartmentModel");
const Availability = require("../../models/hospitalAvailabilityModel");
const CareRequest = require("../../models/hospitalCareRequestModel");
const User = require("../../models/userMode");
const care = require("./hospitalCare");
const careRequests = require("./careRequests");
const activity = require("./activity");
const v = require("./validation");
const { ApplicationError } = require("./applications");
const { isPublicBloodBank: isPublicListing } = require("./listing");

const DAY = 24 * 3600 * 1000;
const LIMITS = Object.freeze({ licenceSoonDays: 30, windowDays: 30, slowAnswerMinutes: 240, missedShare: 0.3, missedMin: 3 });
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

/** Patient request figures for the last 30 days, per hospital. */
async function requestStats(orgIds, { now = Date.now() } = {}) {
  const since = new Date(now - LIMITS.windowDays * DAY);
  const rows = await CareRequest.find({ organizationId: { $in: orgIds }, createdAt: { $gte: since } }).select("organizationId status open createdAt respondedAt cancelReason").lean();
  const out = new Map();
  for (const id of orgIds) {
    const mine = rows.filter((r) => same(r.organizationId, id));
    const answered = mine.filter((r) => r.respondedAt).map((r) => Math.max(0, Math.round((new Date(r.respondedAt) - new Date(r.createdAt)) / 60000)));
    const by = (s) => mine.filter((r) => r.status === s).length;
    out.set(String(id), {
      requests: mine.length,
      accepted: mine.filter((r) => ["accepted", "answered", "completed", "no_show"].includes(r.status) || (r.status === "expired" && r.cancelReason !== "no_answer") || (r.status === "cancelled" && r.respondedAt)).length,
      completed: by("completed") + by("answered"),
      declined: by("declined"),
      unanswered: mine.filter((r) => r.status === "expired" && r.cancelReason === "no_answer").length,
      cancelled: by("cancelled"),
      open: mine.filter((r) => r.open).length,
      waiting: by("pending"),
      medianAnswerMinutes: median(answered),
    });
  }
  return out;
}

async function factsFor(orgIds, { now = Date.now() } = {}) {
  const today = v.pktToday(now);
  const [branches, listings, teams, stats] = await Promise.all([
    Branch.find({ organizationId: { $in: orgIds }, status: { $in: ["active", "under_review"] } }).select("organizationId licence.expiryDate").lean(),
    Hospital.find({ organizationId: { $in: orgIds } }).select("organizationId isVerified isSuspended").lean(),
    Membership.aggregate([{ $match: { organizationId: { $in: orgIds }, status: "active" } }, { $group: { _id: "$organizationId", n: { $sum: 1 } } }]),
    requestStats(orgIds, { now }),
  ]);
  const out = new Map();
  for (const id of orgIds) {
    const key = String(id);
    const bs = branches.filter((b) => same(b.organizationId, key));
    const days = bs.map((b) => daysBetween(today, b.licence.expiryDate)).filter(Number.isFinite);
    out.set(key, {
      branches: bs.length,
      listed: listings.filter((l) => same(l.organizationId, key) && isPublicListing(l)).length,
      team: (teams.find((m) => same(m._id, key)) || {}).n || 0,
      licenceDaysLeft: days.length ? Math.min(...days) : null,
      care: await care.careSummary(id, null, { now }),
      requests: stats.get(key),
    });
  }
  return out;
}

function flagsFrom(org, f) {
  const flags = [];
  if (org.status === "suspended") flags.push({ code: "SUSPENDED", severity: "critical", data: { reason: org.suspension.code || "admin" } });
  if (f.licenceDaysLeft !== null && f.licenceDaysLeft < 0) flags.push({ code: "LICENCE_EXPIRED", severity: "critical", data: {} });
  else if (f.licenceDaysLeft !== null && f.licenceDaysLeft <= LIMITS.licenceSoonDays) flags.push({ code: "LICENCE_EXPIRING", severity: "warning", data: { days: f.licenceDaysLeft } });
  const missed = f.requests.unanswered;
  if (missed >= LIMITS.missedMin && missed / Math.max(1, f.requests.requests) >= LIMITS.missedShare) {
    flags.push({ code: "MISSED_REQUESTS", severity: "critical", data: { missed, requests: f.requests.requests } });
  }
  if (f.requests.medianAnswerMinutes !== null && f.requests.medianAnswerMinutes > LIMITS.slowAnswerMinutes) flags.push({ code: "SLOW_ANSWERS", severity: "warning", data: { minutes: f.requests.medianAnswerMinutes } });
  if (org.status === "verified" && f.care.branchesWithoutDepartments > 0) flags.push({ code: "NO_DEPARTMENTS", severity: "warning", data: { count: f.care.branchesWithoutDepartments } });
  if (org.status === "verified" && f.care.departments > 0 && f.care.services === 0) flags.push({ code: "NO_SERVICES", severity: "warning", data: {} });
  if (org.status === "verified" && f.care.bedsNotReported + f.care.bedsStale > 0) flags.push({ code: "BEDS_OUT_OF_DATE", severity: "info", data: { count: f.care.bedsNotReported + f.care.bedsStale } });
  if (org.status === "verified" && f.listed < f.branches) flags.push({ code: "BRANCH_HIDDEN", severity: "info", data: { hidden: f.branches - f.listed } });
  return flags;
}

/** Verified and suspended hospitals with what needs attention, most urgent first. */
async function list({ status = "all", q = "", flag = "", page = 1, now = Date.now() } = {}) {
  const filter = { type: "hospital", status: { $in: ["verified", "suspended"] } };
  if (status === "verified" || status === "suspended") filter.status = status;
  const search = String(q || "").trim().slice(0, 80);
  if (search) {
    const re = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ legalName: re }, { tradingName: re }, { registrationNumber: re }];
  }
  const orgs = await Organization.find(filter).sort({ verifiedAt: -1 }).limit(1000).lean();
  await careRequests.expireDue({ now });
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
      branches: f.branches,
      listed: f.listed,
      team: f.team,
      licenceDaysLeft: f.licenceDaysLeft,
      departments: f.care.departments,
      services: f.care.services,
      accepting: f.care.accepting,
      bedsFree: f.care.bedsFree,
      bedsTotal: f.care.bedsTotal,
      requests: f.requests,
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
    waitingRequests: rows.reduce((a, r) => a + r.requests.waiting, 0),
    bedsFree: rows.reduce((a, r) => a + r.bedsFree, 0),
  };
  return { items: rows.slice((p - 1) * 50, p * 50).map(({ worst, ...r }) => r), total: rows.length, page: p, limit: 50, totals };
}

/** One hospital in full. */
async function detail(admin, orgId, { now = Date.now() } = {}) {
  if (!isId(orgId)) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  const org = await Organization.findOne({ _id: orgId, type: "hospital" }).lean();
  if (!org) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  const today = v.pktToday(now);
  const [branches, listings, ms, depts, avail, requests, feed, recent] = await Promise.all([
    Branch.find({ organizationId: org._id }).sort({ isMain: -1, createdAt: 1 }).lean(),
    Hospital.find({ organizationId: org._id }).select("branchId isVerified isSuspended organizationId").lean(),
    Membership.find({ organizationId: org._id, status: "active" }).lean(),
    Department.find({ organizationId: org._id, current: true }).sort({ key: 1 }).lean(),
    Availability.find({ organizationId: org._id }).lean(),
    Request.find({ organizationId: org._id }).sort({ createdAt: -1 }).limit(20).select("type status open createdAt").lean(),
    activity.list(org._id, { limit: 20 }),
    CareRequest.find({ organizationId: org._id }).sort({ createdAt: -1 }).limit(20).lean(),
  ]);
  const users = await User.find({ _id: { $in: ms.map((m) => m.userId) } }).select("name").lean();
  const nameOf = (id) => (users.find((u) => same(u._id, id)) || {}).name || "";
  const bn = (id) => (branches.find((b) => same(b._id, id)) || {}).name || "";
  const f = (await factsFor([org._id], { now })).get(String(org._id));
  await auditLog(admin, `Opened the oversight page of the hospital ${org.tradingName || org.legalName}`);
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
    branches: branches.map((b) => {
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
        departments: depts.filter((d) => same(d.branchId, b._id)).map((d) => care.departmentView(d)),
        beds: care.bedsView(avail.find((a) => same(a.branchId, b._id)), now),
      };
    }),
    team: ms.map((m) => ({ name: nameOf(m.userId), role: m.role, since: m.createdAt })),
    care: f.care,
    requests30d: f.requests,
    recentRequests: recent.map((r) => careRequests.adminView(r, bn(r.branchId))),
    organizationRequests: requests.map((r) => ({ id: String(r._id), type: r.type, status: r.status, open: r.open, createdAt: r.createdAt })),
    activity: feed.items,
  };
}

async function requestsAcross({ status = "", orgId = "", before = null, limit = 50, now = Date.now() } = {}) {
  await careRequests.expireDue({ now });
  const filter = {};
  if (status === "open") filter.open = true;
  else if (CareRequest.STATUSES.includes(status)) filter.status = status;
  if (orgId) {
    if (!isId(orgId)) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
    filter.organizationId = orgId;
  }
  if (before && isId(before)) {
    const last = await CareRequest.findById(before).select("createdAt").lean();
    if (last) filter.$or = [{ createdAt: { $lt: last.createdAt } }, { createdAt: last.createdAt, _id: { $lt: last._id } }];
  }
  const n = Math.min(100, Math.max(1, Number(limit) || 50));
  const rows = await CareRequest.find(filter).sort({ createdAt: -1, _id: -1 }).limit(n + 1).lean();
  const branches = await Branch.find({ _id: { $in: rows.map((r) => r.branchId) } }).select("name").lean();
  const bn = (id) => (branches.find((b) => same(b._id, id)) || {}).name || "";
  return { items: rows.slice(0, n).map((r) => careRequests.adminView(r, bn(r.branchId))), hasMore: rows.length > n };
}

module.exports = { LIMITS, setAuditWriter, list, detail, requests: requestsAcross, flagsFrom };
