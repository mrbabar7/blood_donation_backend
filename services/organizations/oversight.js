// Platform oversight of verified organizations (F9): what the admin team sees about each
// blood bank (standing, branches, licences, team, stock, blood requests, activity), what
// needs their attention across all of them, and a report for a period with a CSV export.
// Read-only: suspending and reinstating stay with the review actions (review.js), and
// every open of an organization's page is written to the admin audit log.
const mongoose = require("mongoose");
const Organization = require("../../models/organizationModel");
const Branch = require("../../models/organizationBranchModel");
const Membership = require("../../models/organizationMembershipModel");
const Request = require("../../models/organizationRequestModel");
const BloodBank = require("../../models/bankModel");
const BloodRequest = require("../../models/bloodBankRequestModel");
const Unit = require("../../models/bloodUnitModel");
const Operation = require("../../models/bloodStockOperationModel");
const User = require("../../models/userMode");
const activity = require("./activity");
const v = require("./validation");
const pause = require("./branchPause");
const { ApplicationError } = require("./applications");
const { isPublicListing } = require("./listing");
const oldRecords = require("../bloodBank/oldRecords");
const { freeByGroup, expiringByBranch } = require("../bloodBank/levels");
const { licenceState, standingOf, standingsOf } = require("./standing");
const { ANSWERED_AT, answerTimes, median } = require("../bloodBank/report");

const DAY = 24 * 3600 * 1000;
const LIMITS = Object.freeze({ licenceSoonDays: 30, staleStockDays: 3, slowAnswerMinutes: 120, reportMaxDays: 366 });
const isId = (x) => mongoose.isValidObjectId(x);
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

/** Facts per organization that drive flags, in a few grouped queries. */
async function factsFor(orgIds, { now = Date.now() } = {}) {
  const today = v.pktToday(now);
  const branches = await Branch.find({ organizationId: { $in: orgIds }, status: { $in: ["active", "under_review"] } }).select("organizationId name isMain licence.expiryDate status").lean();
  const branchIds = branches.map((b) => b._id);
  const [listings, members, openRes, slowRes, bags] = await Promise.all([
    BloodBank.find({ organizationId: { $in: orgIds } }).select("organizationId branchId stockUpdatedAt isVerified isSuspended").lean(),
    Membership.aggregate([{ $match: { organizationId: { $in: orgIds }, status: "active" } }, { $group: { _id: "$organizationId", n: { $sum: 1 } } }]),
    BloodRequest.aggregate([{ $match: { organizationId: { $in: orgIds }, status: { $in: [...BloodRequest.WAITING, ...BloodRequest.RESERVED] } } }, { $group: { _id: { o: "$organizationId", s: "$status" }, n: { $sum: 1 } } }]),
    // Not those where the bank waits for the person's reply.
    BloodRequest.aggregate([
      { $match: { organizationId: { $in: orgIds }, status: { $in: ["sent", "checking"] }, createdAt: { $lte: new Date(now - LIMITS.slowAnswerMinutes * 60000) } } },
      { $group: { _id: "$organizationId", n: { $sum: 1 } } },
    ]),
    Unit.aggregate([
      { $match: { branchId: { $in: branchIds }, state: "free", expiresAt: { $gt: new Date(now) } } },
      { $group: { _id: "$organizationId", units: { $sum: 1 } } },
    ]),
  ]);
  const out = new Map();
  for (const id of orgIds) {
    const key = String(id);
    const bs = branches.filter((b) => String(b.organizationId) === key);
    const ls = listings.filter((l) => String(l.organizationId) === key);
    const licenceDays = bs.map((b) => daysBetween(today, b.licence.expiryDate)).filter((n) => Number.isFinite(n));
    const stockTimes = ls.map((l) => (l.stockUpdatedAt ? new Date(l.stockUpdatedAt).getTime() : 0));
    const count = (list) => openRes.filter((r) => String(r._id.o) === key && list.includes(r._id.s)).reduce((a, r) => a + r.n, 0);
    out.set(key, {
      branches: bs.length,
      listed: ls.filter(isPublicListing).length,
      team: (members.find((m) => String(m._id) === key) || {}).n || 0,
      licenceDaysLeft: licenceDays.length ? Math.min(...licenceDays) : null,
      oldestStockAt: stockTimes.length ? (Math.min(...stockTimes) || null) : null,
      neverSetStock: stockTimes.some((t) => !t),
      pending: count(BloodRequest.WAITING),
      held: count(BloodRequest.RESERVED),
      slow: (slowRes.find((r) => String(r._id) === key) || {}).n || 0,
      unitsInStock: (bags.find((l) => String(l._id) === key) || {}).units || 0,
    });
  }
  return out;
}

function flagsFrom(org, f, now) {
  const flags = [];
  if (org.status === "suspended") flags.push({ code: "SUSPENDED", severity: "critical", data: { reason: org.suspension.code || "admin" } });
  if (f.licenceDaysLeft !== null && f.licenceDaysLeft < 0) flags.push({ code: "LICENCE_EXPIRED", severity: "critical", data: {} });
  else if (f.licenceDaysLeft !== null && f.licenceDaysLeft <= LIMITS.licenceSoonDays) flags.push({ code: "LICENCE_EXPIRING", severity: "warning", data: { days: f.licenceDaysLeft } });
  if (f.slow > 0) flags.push({ code: "SLOW_ANSWERS", severity: "critical", data: { count: f.slow } });
  if (org.status === "verified" && f.neverSetStock) flags.push({ code: "STOCK_NEVER_SET", severity: "warning", data: {} });
  else if (org.status === "verified" && f.oldestStockAt && now - f.oldestStockAt > LIMITS.staleStockDays * DAY) {
    flags.push({ code: "STOCK_STALE", severity: "warning", data: { days: Math.floor((now - f.oldestStockAt) / DAY) } });
  }
  if (org.status === "verified" && f.listed < f.branches) flags.push({ code: "BRANCH_HIDDEN", severity: "info", data: { hidden: f.branches - f.listed } });
  return flags;
}

/** Verified and suspended organizations with what needs attention, most urgent first. */
async function list({ status = "all", q = "", flag = "", page = 1, now = Date.now() } = {}) {
  const filter = { _id: { $nin: await oldRecords.ids() }, type: "bloodbank", status: { $in: ["verified", "suspended"] } };
  if (status === "verified" || status === "suspended") filter.status = status;
  const search = String(q || "").trim().slice(0, 80);
  if (search) {
    const re = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ legalName: re }, { tradingName: re }, { registrationNumber: re }];
  }
  const orgs = await Organization.find(filter).sort({ verifiedAt: -1 }).limit(2000).lean();
  const facts = await factsFor(orgs.map((o) => o._id), { now });
  const standings = await standingsOf(orgs, now);
  const owners = await Membership.find({ organizationId: { $in: orgs.map((o) => o._id) }, role: "owner", status: "active" }).select("organizationId userId").lean();
  const ownerUsers = await User.find({ _id: { $in: owners.map((m) => m.userId) } }).select("name").lean();
  const rank = { critical: 0, warning: 1, info: 2 };
  let rows = orgs.map((o) => {
    const f = facts.get(String(o._id));
    const flags = flagsFrom(o, f, now);
    const owner = owners.find((m) => String(m.organizationId) === String(o._id));
    const ownerUser = owner && ownerUsers.find((u) => String(u._id) === String(owner.userId));
    return {
      id: String(o._id),
      applicationId: String(o.applicationId),
      name: o.tradingName || o.legalName,
      legalName: o.legalName,
      province: o.province,
      status: o.status,
      standing: standings.get(String(o._id)),
      verifiedAt: o.verifiedAt,
      ownerName: ownerUser ? ownerUser.name : "",
      ...f,
      flags,
      worst: flags.length ? Math.min(...flags.map((x) => rank[x.severity])) : 3,
    };
  });
  if (flag) rows = rows.filter((r) => r.flags.some((x) => x.code === flag));
  rows.sort((a, b) => a.worst - b.worst || b.slow - a.slow || String(a.name).localeCompare(String(b.name)));
  const p = Math.max(1, Number(page) || 1);
  const totals = {
    organizations: rows.length,
    suspended: rows.filter((r) => r.status === "suspended").length,
    needsAttention: rows.filter((r) => r.worst <= 1).length,
    waitingRequests: rows.reduce((a, r) => a + r.pending, 0),
    slowRequests: rows.reduce((a, r) => a + r.slow, 0),
  };
  return { items: rows.slice((p - 1) * 50, p * 50).map(({ worst, ...r }) => r), total: rows.length, page: p, limit: 50, totals };
}

/** One organization in full, for the admin team. */
async function detail(admin, orgId, { now = Date.now() } = {}) {
  if (!isId(orgId)) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  const org = await Organization.findById(orgId).lean();
  if (!org || !["verified", "suspended", "closed"].includes(org.status) || (await oldRecords.isOld(org._id))) throw new ApplicationError(404, "NOT_FOUND", "Organization not found.");
  const today = v.pktToday(now);
  const since = new Date(now - 30 * DAY);
  const [branches, listings, memberships, requests, feed, resStats, answers, outflow] = await Promise.all([
    Branch.find({ organizationId: org._id }).sort({ isMain: -1, createdAt: 1 }).lean(),
    BloodBank.find({ organizationId: org._id }).lean(),
    Membership.find({ organizationId: org._id, status: "active" }).lean(),
    Request.find({ organizationId: org._id }).sort({ createdAt: -1 }).limit(20).select("type status open createdAt").lean(),
    activity.list(org._id, { limit: 50 }),
    BloodRequest.aggregate([{ $match: { organizationId: org._id, createdAt: { $gte: since } } }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
    answerTimes({ organizationId: org._id, createdAt: { $gte: since } }),
    Operation.aggregate([
      { $match: { organizationId: org._id, at: { $gte: since }, type: { $in: ["issued", "discarded", "expired"] } } },
      { $group: { _id: { t: "$type", r: "$reason" }, units: { $sum: "$units" } } },
    ]),
  ]);
  const free = await freeByGroup(branches.map((b) => b._id), now);
  const users = await User.find({ _id: { $in: memberships.map((m) => m.userId) } }).select("name email phone").lean();
  await auditLog(admin, `Opened the oversight page of ${org.tradingName || org.legalName}`);
  return {
    organization: {
      id: String(org._id),
      applicationId: String(org.applicationId),
      name: org.tradingName || org.legalName,
      legalName: org.legalName,
      legalForm: org.legalForm,
      registrationNumber: org.registrationNumber,
      province: org.province,
      status: org.status,
      standing: standingOf(org, branches, now),
      verifiedAt: org.verifiedAt,
      suspension: org.status === "suspended" ? org.suspension : null,
    },
    branches: branches.map((b) => {
      const l = listings.find((x) => String(x.branchId) === String(b._id));
      return {
        id: String(b._id),
        name: b.name,
        isMain: !!b.isMain,
        status: b.status,
        city: b.address.city,
        fullAddress: b.address.fullAddress,
        phone: b.phone,
        location: b.location,
        licence: { number: b.licence.number, expiryDate: b.licence.expiryDate, daysLeft: daysBetween(today, b.licence.expiryDate) },
        listed: !!(l && isPublicListing(l)),
        hiddenReason: l && !isPublicListing(l) ? l.suspendReason || "" : b.status === "closed" ? "Branch closed" : "",
        listingId: l ? String(l._id) : null,
        stock: l ? l.stock : [],
        stockUpdatedAt: l ? l.stockUpdatedAt : null,
        unitsByGroup: free.get(String(b._id)),
        closedReason: b.closedReason || "",
        ...pause.view(b, { platform: true }),
      };
    }),
    team: memberships.map((m) => {
      const u = users.find((x) => String(x._id) === String(m.userId)) || {};
      return {
        id: String(m._id),
        name: u.name || "",
        email: u.email || "",
        phone: u.phone || "",
        role: m.role,
        branchIds: (m.branchIds || []).map(String),
        branchRoles: (m.branchRoles || []).map((r) => ({ branchId: String(r.branchId), role: r.role })),
        since: m.createdAt,
      };
    }),
    requests: requests.map((r) => ({ id: String(r._id), type: r.type, status: r.status, open: r.open, createdAt: r.createdAt })),
    bloodRequests30d: {
      byStatus: Object.fromEntries(resStats.map((x) => [x._id, x.n])),
      medianAnswerMinutes: median(answers),
    },
    stock30d: outflow.map((x) => ({ type: x._id.t, reason: x._id.r || "", units: x.units })),
    activity: feed.items,
  };
}

/** The blood banks of the platform whose branches, stock and activity are watched. */
async function watched() {
  const orgs = await Organization.find({ _id: { $nin: await oldRecords.ids() }, type: "bloodbank", status: { $in: ["verified", "suspended"] } }).select("legalName tradingName status").limit(2000).lean();
  return new Map(orgs.map((o) => [String(o._id), { id: String(o._id), name: o.tradingName || o.legalName, status: o.status }]));
}
const paged = (rows, page) => {
  const p = Math.max(1, Number(page) || 1);
  return { items: rows.slice((p - 1) * 50, p * 50), total: rows.length, page: p, limit: 50 };
};

/** The licence of every open branch, the one that ends first on top, with a renewal under way. */
async function licences({ state = "", page = 1, now = Date.now() } = {}) {
  const orgs = await watched();
  const organizationId = { $in: [...orgs.keys()] };
  const [branches, renewals] = await Promise.all([
    Branch.find({ organizationId, status: "active" }).select("organizationId name address.city isMain licence").lean(),
    Request.find({ organizationId, type: "licence_renewal", open: true }).select("branchId status").lean(),
  ]);
  const rows = branches.map((b) => {
    const { daysLeft, state: standing } = licenceState(b, now);
    const renewal = renewals.find((r) => String(r.branchId) === String(b._id));
    return {
      branchId: String(b._id), branchName: b.name, isMain: !!b.isMain, city: b.address.city, bank: orgs.get(String(b.organizationId)),
      number: b.licence.number, kind: b.licence.kind || "", expiryDate: b.licence.expiryDate, daysLeft, state: standing,
      renewal: renewal ? { id: String(renewal._id), status: renewal.status } : null,
    };
  });
  const totals = { valid: 0, expiring: 0, expired: 0, renewals: rows.filter((r) => r.renewal && r.renewal.status === "submitted").length };
  for (const r of rows) totals[r.state] += 1;
  const shown = state === "renewal" ? rows.filter((r) => r.renewal) : state ? rows.filter((r) => r.state === state) : rows;
  shown.sort((a, b) => (a.daysLeft ?? -1) - (b.daysLeft ?? -1) || a.bank.name.localeCompare(b.bank.name));
  return { ...paged(shown, page), totals };
}

/** The stock of every open branch: what is free, about to expire or never counted. The oldest update first. */
async function stockHealth({ issue = "", page = 1, now = Date.now() } = {}) {
  const orgs = await watched();
  const branches = await Branch.find({ organizationId: { $in: [...orgs.keys()] }, status: "active" }).select("organizationId name address.city isMain").lean();
  const ids = branches.map((b) => b._id);
  const [listings, units, expiring, groups] = await Promise.all([
    BloodBank.find({ branchId: { $in: ids } }).select("branchId stockUpdatedAt").lean(),
    Unit.aggregate([
      { $match: { branchId: { $in: ids }, $or: [{ state: "testing" }, { state: { $in: ["free", "held"] }, expiresAt: { $gt: new Date(now) } }] } },
      { $group: { _id: { b: "$branchId", s: "$state" }, n: { $sum: 1 } } },
    ]),
    expiringByBranch(ids, now),
    freeByGroup(ids, now),
  ]);
  const rows = branches.map((b) => {
    const id = String(b._id);
    const of = (state) => (units.find((u) => String(u._id.b) === id && u._id.s === state) || {}).n || 0;
    const updatedAt = (listings.find((l) => String(l.branchId) === id) || {}).stockUpdatedAt || null;
    const issues = [];
    if (!updatedAt) issues.push("never_set");
    else if (now - new Date(updatedAt).getTime() > LIMITS.staleStockDays * DAY) issues.push("stale");
    if (expiring.get(id)) issues.push("expiring");
    if (updatedAt && !of("free")) issues.push("empty");
    return {
      branchId: id, branchName: b.name, isMain: !!b.isMain, city: b.address.city, bank: orgs.get(String(b.organizationId)),
      free: of("free"), held: of("held"), testing: of("testing"), expiring: expiring.get(id) || 0, byGroup: groups.get(id), updatedAt, issues,
    };
  });
  const count = (key) => rows.filter((r) => r.issues.includes(key)).length;
  const totals = { branches: rows.length, units: rows.reduce((a, r) => a + r.free, 0), never_set: count("never_set"), stale: count("stale"), expiring: count("expiring"), empty: count("empty") };
  const shown = issue ? rows.filter((r) => r.issues.includes(issue)) : rows;
  shown.sort((a, b) => new Date(a.updatedAt || 0) - new Date(b.updatedAt || 0) || a.bank.name.localeCompare(b.bank.name));
  return { ...paged(shown, page), totals };
}

/** What happened at every blood bank, newest first. */
async function bankActivity({ before = null, orgId = "" } = {}) {
  const orgs = await watched();
  const ids = orgId ? [orgId].filter((id) => orgs.has(String(id))) : [...orgs.keys()];
  const feed = await activity.list({ $in: ids }, { before, limit: 50 });
  const names = await Branch.find({ _id: { $in: feed.items.map((a) => a.branchId).filter(Boolean) } }).select("name").lean();
  return {
    items: feed.items.map(({ organizationId, ...a }) => ({ ...a, bank: orgs.get(organizationId), branchName: (names.find((b) => String(b._id) === a.branchId) || {}).name || "" })),
    hasMore: feed.hasMore,
  };
}

/** Blood requests across organizations, read-only; never who asked or how to reach them. */
async function bloodRequests({ status = "", orgId = "", before = null, limit = 50 } = {}) {
  const filter = { organizationId: { $nin: await oldRecords.ids() } };
  if (BloodRequest.STATUSES.includes(status)) filter.status = status;
  if (orgId && isId(orgId)) filter.organizationId.$eq = new mongoose.Types.ObjectId(String(orgId));
  if (before && isId(before)) {
    const last = await BloodRequest.findById(before).select("createdAt").lean();
    if (last) filter.$or = [{ createdAt: { $lt: last.createdAt } }, { createdAt: last.createdAt, _id: { $lt: last._id } }];
  }
  const n = Math.min(100, Math.max(1, Number(limit) || 50));
  const rows = await BloodRequest.aggregate([{ $match: filter }, { $sort: { createdAt: -1, _id: -1 } }, { $limit: n + 1 }, { $addFields: { answeredAt: ANSWERED_AT } }]);
  return {
    items: rows.slice(0, n).map((r) => ({
      id: String(r._id),
      number: r.number,
      organizationId: String(r.organizationId),
      bankName: r.bankName,
      branchName: r.branchName,
      bloodGroup: r.bloodGroup,
      component: r.component,
      units: r.units,
      urgency: r.urgency,
      status: r.status,
      closedReason: r.closedReason || "",
      createdAt: r.createdAt,
      answerMinutes: r.answeredAt ? Math.round((new Date(r.answeredAt) - new Date(r.createdAt)) / 60000) : null,
    })),
    hasMore: rows.length > n,
  };
}

function parsePeriod({ from, to, now = Date.now() }) {
  const today = v.pktToday(now);
  const end = v.parseDay(to) || today;
  const start = v.parseDay(from) || new Date(Date.parse(`${end}T00:00:00Z`) - 29 * DAY).toISOString().slice(0, 10);
  if (start > end) throw new ApplicationError(400, "INVALID", "The start date must be before the end date.", { from: "Before the end date." });
  if (daysBetween(start, end) > LIMITS.reportMaxDays) throw new ApplicationError(400, "INVALID", "Choose a period of up to a year.", { from: "Up to a year." });
  // Pakistan days: midnight PKT is 19:00 UTC the day before.
  const gte = new Date(Date.parse(`${start}T00:00:00Z`) - 5 * 3600 * 1000);
  const lt = new Date(Date.parse(`${end}T00:00:00Z`) + DAY - 5 * 3600 * 1000);
  return { start, end, gte, lt };
}

/** Totals and one row per organization for a period (default: the last 30 days). */
async function report({ from, to, now = Date.now() } = {}) {
  const { start, end, gte, lt } = parsePeriod({ from, to, now });
  const current = { _id: { $nin: await oldRecords.ids() } };
  const orgs = await Organization.find({ ...current, type: "bloodbank", status: { $in: ["verified", "suspended", "closed"] } }).select("legalName tradingName status province").lean();
  const ids = orgs.map((o) => o._id);
  const asked = { organizationId: { $in: ids }, createdAt: { $gte: gte, $lt: lt } };
  const [res, answers, moves, declines, newOrgs, branches] = await Promise.all([
    BloodRequest.aggregate([{ $match: asked }, { $group: { _id: { o: "$organizationId", s: "$status" }, n: { $sum: 1 } } }]),
    answerTimes(asked),
    Operation.aggregate([{ $match: { organizationId: { $in: ids }, type: { $in: ["received", "issued", "discarded", "expired"] }, at: { $gte: gte, $lt: lt } } }, { $group: { _id: { o: "$organizationId", t: "$type" }, units: { $sum: "$units" } } }]),
    BloodRequest.aggregate([{ $match: { ...asked, status: "not_provided" } }, { $group: { _id: "$closedReason", n: { $sum: 1 } } }]),
    Organization.countDocuments({ ...current, type: "bloodbank", verifiedAt: { $gte: gte, $lt: lt } }),
    Branch.aggregate([{ $match: { organizationId: { $in: ids }, status: "active" } }, { $group: { _id: "$organizationId", n: { $sum: 1 } } }]),
  ]);
  const stat = (o, s) => res.filter((r) => (!o || String(r._id.o) === String(o)) && (!s || r._id.s === s)).reduce((a, r) => a + r.n, 0);
  const move = (o, t) => moves.filter((m) => (!o || String(m._id.o) === String(o)) && m._id.t === t).reduce((a, m) => a + m.units, 0);
  const rowFor = (o) => {
    const mine = answers.filter((a) => String(a.o) === String(o._id));
    return {
      id: String(o._id),
      name: o.tradingName || o.legalName,
      province: o.province,
      status: o.status,
      branches: (branches.find((b) => String(b._id) === String(o._id)) || {}).n || 0,
      requests: stat(o._id),
      answered: mine.length,
      collected: stat(o._id, "collected"),
      notProvided: stat(o._id, "not_provided"),
      notAnswered: stat(o._id, "not_answered"),
      notCollected: stat(o._id, "not_collected"),
      cancelled: stat(o._id, "cancelled"),
      medianAnswerMinutes: median(mine),
      unitsReceived: move(o._id, "received"),
      unitsIssued: move(o._id, "issued"),
      unitsDiscarded: move(o._id, "discarded"),
      unitsExpired: move(o._id, "expired"),
    };
  };
  const rows = orgs.map(rowFor).sort((a, b) => b.requests - a.requests || a.name.localeCompare(b.name));
  const received = stat(null);
  const collected = stat(null, "collected");
  return {
    period: { from: start, to: end },
    totals: {
      organizations: orgs.filter((o) => o.status === "verified").length,
      suspended: orgs.filter((o) => o.status === "suspended").length,
      newlyVerified: newOrgs,
      requests: received,
      collected,
      collectedRate: received ? Math.round((collected / received) * 100) : null,
      notProvided: stat(null, "not_provided"),
      notAnswered: stat(null, "not_answered"),
      notCollected: stat(null, "not_collected"),
      medianAnswerMinutes: median(answers),
      unitsIssued: move(null, "issued"),
      unitsDiscarded: move(null, "discarded"),
      unitsExpired: move(null, "expired"),
      notProvidedReasons: Object.fromEntries(declines.map((d) => [d._id || "unspecified", d.n])),
    },
    rows,
  };
}

const CSV_COLUMNS = [
  ["name", "Organization"],
  ["province", "Province"],
  ["status", "Status"],
  ["branches", "Active branches"],
  ["requests", "Requests"],
  ["answered", "Answered"],
  ["collected", "Collected"],
  ["notProvided", "Not provided"],
  ["notAnswered", "Not answered"],
  ["notCollected", "Not collected"],
  ["cancelled", "Cancelled by the person"],
  ["medianAnswerMinutes", "Median minutes to answer"],
  ["unitsReceived", "Units received"],
  ["unitsIssued", "Units issued"],
  ["unitsDiscarded", "Units discarded"],
  ["unitsExpired", "Units expired"],
];

/** The report as CSV. Cells that start like a formula are prefixed so spreadsheets don't run them. */
function reportCsv(r) {
  const cell = (val) => {
    let s = val === null || val === undefined ? "" : String(val);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [CSV_COLUMNS.map(([, h]) => cell(h)).join(",")];
  for (const row of r.rows) lines.push(CSV_COLUMNS.map(([k]) => cell(row[k])).join(","));
  return `${lines.join("\n")}\n`;
}

module.exports = { LIMITS, setAuditWriter, list, detail, licences, stockHealth, bankActivity, bloodRequests, report, reportCsv, flagsFrom };
