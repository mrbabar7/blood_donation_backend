// Departments, services and availability of verified hospitals (Hospitals).
//
// Each branch of a hospital lists its departments, and each department the services it
// offers (from the catalogue in hospitalCatalogue.js, or "other" with a name), with fees,
// whether a referral is needed, whether patients may ask for it in the app, and how
// available it is now. Each branch also reports its beds: how many of each type and how
// many are free. Coordinators and managers change departments and services; reception
// can update availability and beds. Everything the public sees is copied onto the
// branch's listing so search can filter on it.
const mongoose = require("mongoose");
const Department = require("../../models/hospitalDepartmentModel");
const Availability = require("../../models/hospitalAvailabilityModel");
const Branch = require("../../models/organizationBranchModel");
const Organization = require("../../models/organizationModel");
const members = require("./members");
const activity = require("./activity");
const cat = require("./hospitalCatalogue");
const { ApplicationError } = require("./applications");
const { validatePhone } = require("../../utils/directoryValidation");

const LIMITS = Object.freeze({
  departmentsPerBranch: 40,
  servicesPerDepartment: 30,
  // Bed counts older than this are shown as out of date and raise an alert.
  staleHours: 12,
});
const HOUR = 3600 * 1000;
const isId = (x) => mongoose.isValidObjectId(x);
const same = (a, b) => String(a) === String(b);
const str = (x) => (typeof x === "string" ? x.trim().replace(/\s+/g, " ") : "");
const slugOf = (key, name) => (key === "other" ? `other:${str(name).toLowerCase()}` : key);

async function access(user, orgId, permission, branchId = null) {
  if (branchId && !isId(branchId)) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  const ctx = await members.requireOrgPermission(user._id, orgId, permission, { branchId });
  if (ctx.org.type !== "hospital") throw new ApplicationError(404, "NOT_FOUND", "This isn't part of this organization.");
  return ctx;
}

async function activeBranch(org, branchId) {
  if (!isId(branchId)) throw new ApplicationError(400, "VALIDATION_FAILED", "Choose a branch.", { branchId: "Choose a branch." });
  const b = await Branch.findOne({ _id: branchId, organizationId: org._id }).lean();
  if (!b) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  if (b.status !== "active") throw new ApplicationError(409, "BRANCH_NOT_ACTIVE", "This branch isn't active.");
  return b;
}

async function loadDepartment(user, orgId, deptId, permission) {
  if (!isId(deptId)) throw new ApplicationError(404, "NOT_FOUND", "Department not found.");
  const pre = await access(user, orgId, permission);
  const d = await Department.findOne({ _id: deptId, organizationId: pre.org._id, current: true }).lean();
  if (!d) throw new ApplicationError(404, "NOT_FOUND", "Department not found.");
  const ctx = await access(user, orgId, permission, d.branchId);
  return { ...ctx, d };
}

const stale = (at, now) => !at || now - new Date(at).getTime() > LIMITS.staleHours * HOUR;

// ---- views -------------------------------------------------------------------------------

function serviceView(s, { internal = false } = {}) {
  const out = {
    id: String(s._id),
    key: s.key,
    name: cat.serviceLabel(s),
    mode: cat.serviceMode(s),
    bed: cat.serviceBed(s),
    description: s.description,
    feeMin: s.feeMin,
    feeMax: s.feeMax,
    needsReferral: !!s.needsReferral,
    accepting: !!s.accepting,
    availability: s.availability,
    availabilityNote: s.availabilityNote,
    availabilityAt: s.availabilityAt,
  };
  if (internal) out.customName = s.key === "other" ? s.name : "";
  return out;
}

function departmentView(d, { internal = false } = {}) {
  return {
    id: String(d._id),
    branchId: String(d.branchId),
    key: d.key,
    name: cat.departmentLabel(d),
    phone: d.phone,
    headName: d.headName,
    hours: d.hours,
    services: (d.services || []).filter((s) => !s.removedAt).map((s) => serviceView(s, { internal })),
    ...(internal ? { customName: d.key === "other" ? d.name : "", revision: d.revision, updatedAt: d.updatedAt } : {}),
  };
}

function bedsView(a, now = Date.now()) {
  if (!a) return { beds: [], note: "", reportedAt: null, stale: true, revision: 0, updatedByName: "" };
  return {
    beds: (a.beds || []).map((b) => ({ kind: b.kind, label: cat.BEDS[b.kind] || b.kind, total: b.total, free: b.free })),
    note: a.note,
    reportedAt: a.reportedAt,
    stale: stale(a.reportedAt, now),
    revision: a.revision,
    updatedByName: a.updatedByName,
  };
}

// ---- listing facts -----------------------------------------------------------------------

/** What a branch's public listing carries for search (called by listing.syncBranch). */
async function listingFacts(branchId) {
  const [depts, avail] = await Promise.all([
    Department.find({ branchId, current: true }).lean(),
    Availability.findOne({ branchId }).lean(),
  ]);
  const services = depts.flatMap((d) => (d.services || []).filter((s) => !s.removedAt));
  const bedsFree = {};
  for (const b of (avail && avail.beds) || []) bedsFree[b.kind] = b.free;
  return {
    departmentKeys: [...new Set(depts.map((d) => d.key))],
    departmentLabels: [...new Set(depts.map((d) => cat.departmentLabel(d)))].slice(0, 30),
    serviceKeys: [...new Set(services.map((s) => s.key))],
    requestableServiceKeys: [...new Set(services.filter((s) => s.accepting && s.availability !== "unavailable" && cat.serviceMode(s) !== "emergency").map((s) => s.key))],
    bedsFree,
    availabilityUpdatedAt: avail ? avail.reportedAt : null,
  };
}

async function refreshListing(orgId, branchId) {
  const org = await Organization.findById(orgId).lean();
  const branch = await Branch.findById(branchId).lean();
  if (!org || !branch) return;
  await require("./listing").syncBranch(org, branch);
}

// ---- staff: read --------------------------------------------------------------------------

/** Departments, services and beds of the branches the member covers. */
async function overview(user, orgId, { branchId = null, now = Date.now() } = {}) {
  const { membership, org } = await access(user, orgId, "departments.view", branchId);
  const filter = { organizationId: org._id, status: { $in: ["active", "under_review"] } };
  if (branchId) filter._id = branchId;
  else if ((membership.branchIds || []).length) filter._id = { $in: membership.branchIds };
  const branches = await Branch.find(filter).sort({ isMain: -1, createdAt: 1 }).lean();
  const ids = branches.map((b) => b._id);
  const [depts, avail] = await Promise.all([
    Department.find({ branchId: { $in: ids }, current: true }).sort({ key: 1, name: 1 }).lean(),
    Availability.find({ branchId: { $in: ids } }).lean(),
  ]);
  const role = membership.role;
  return {
    canManage: members.roleCan(role, "departments.manage", "hospital"),
    canUpdateAvailability: members.roleCan(role, "availability.update", "hospital") && org.status === "verified",
    staleHours: LIMITS.staleHours,
    branches: branches.map((b) => ({
      id: String(b._id),
      name: b.name,
      isMain: !!b.isMain,
      status: b.status,
      departments: depts.filter((d) => same(d.branchId, b._id)).map((d) => departmentView(d, { internal: true })),
      beds: bedsView(avail.find((a) => same(a.branchId, b._id)), now),
    })),
  };
}

// ---- staff: departments --------------------------------------------------------------------

function validateDepartment(body, { creating }) {
  const errors = {};
  const out = {};
  if (creating) {
    if (!Object.prototype.hasOwnProperty.call(cat.DEPARTMENTS, body.key)) errors.key = "Choose a department.";
    else out.key = body.key;
  }
  if ("name" in body || (creating && body.key === "other")) {
    out.name = str(body.name).slice(0, 60);
  }
  if ("phone" in body) {
    if (str(body.phone)) {
      const p = validatePhone(body.phone);
      if (p.error) errors.phone = p.error;
      else out.phone = p.value;
    } else out.phone = "";
  }
  if ("headName" in body) out.headName = str(body.headName).slice(0, 60);
  if ("hours" in body) out.hours = str(body.hours).slice(0, 80);
  if (Object.keys(errors).length) throw new ApplicationError(400, "VALIDATION_FAILED", Object.values(errors)[0], errors);
  return out;
}

async function addDepartment(user, orgId, body = {}) {
  const pre = await access(user, orgId, "departments.manage");
  const branch = await activeBranch(pre.org, body.branchId);
  const ctx = await access(user, orgId, "departments.manage", branch._id);
  const data = validateDepartment(body, { creating: true });
  if (data.key === "other" && (data.name || "").length < 2) throw new ApplicationError(400, "VALIDATION_FAILED", "Name the department.", { name: "Name the department." });
  if (data.key !== "other") data.name = "";
  const count = await Department.countDocuments({ branchId: branch._id, current: true });
  if (count >= LIMITS.departmentsPerBranch) throw new ApplicationError(409, "TOO_MANY", `A branch can list up to ${LIMITS.departmentsPerBranch} departments.`);
  let d;
  try {
    d = await Department.create({ ...data, organizationId: ctx.org._id, branchId: branch._id, slug: slugOf(data.key, data.name) });
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "DEPARTMENT_EXISTS", "This branch already lists that department.");
    throw err;
  }
  await activity.record({ organizationId: ctx.org._id, branchId: branch._id, type: "department_added", actor: user, data: { name: cat.departmentLabel(d) } });
  await refreshListing(ctx.org._id, branch._id);
  return departmentView(d.toObject(), { internal: true });
}

/** Applies a change to a department, only if nobody changed it since `revision`. */
async function saveDepartment(d, update, revision) {
  const filter = { _id: d._id, current: true };
  if (revision !== undefined && revision !== null && revision !== "") filter.revision = Number(revision);
  const next = await Department.findOneAndUpdate(filter, { ...update, $inc: { revision: 1 } }, { new: true, runValidators: true }).lean();
  if (!next) throw new ApplicationError(409, "STALE", "Someone else changed this department. Reload it.");
  return next;
}

async function updateDepartment(user, orgId, deptId, body = {}) {
  const { org, d } = await loadDepartment(user, orgId, deptId, "departments.manage");
  const data = validateDepartment(body, { creating: false });
  const set = {};
  for (const k of ["phone", "headName", "hours"]) if (k in data) set[k] = data[k];
  if (d.key === "other" && "name" in data) {
    if (data.name.length < 2) throw new ApplicationError(400, "VALIDATION_FAILED", "Name the department.", { name: "Name the department." });
    set.name = data.name;
    set.slug = slugOf("other", data.name);
  }
  let next;
  try {
    next = await saveDepartment(d, { $set: set }, body.revision);
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "DEPARTMENT_EXISTS", "This branch already lists that department.");
    throw err;
  }
  await activity.record({ organizationId: org._id, branchId: d.branchId, type: "department_updated", actor: user, data: { name: cat.departmentLabel(next) } });
  await refreshListing(org._id, d.branchId);
  return departmentView(next, { internal: true });
}

async function removeDepartment(user, orgId, deptId, body = {}, { now = Date.now() } = {}) {
  const { org, d } = await loadDepartment(user, orgId, deptId, "departments.manage");
  await saveDepartment(d, { $set: { current: false, removedAt: new Date(now) } }, body.revision);
  const closed = await require("./careRequests").closeWhere({ departmentId: d._id, open: true }, "department_removed", { now });
  await activity.record({ organizationId: org._id, branchId: d.branchId, type: "department_removed", actor: user, data: { name: cat.departmentLabel(d), closed } });
  await refreshListing(org._id, d.branchId);
  return { removed: true, closedRequests: closed };
}

// ---- staff: services -----------------------------------------------------------------------

function validateService(body, { creating }) {
  const errors = {};
  const out = {};
  if (creating) {
    if (!Object.prototype.hasOwnProperty.call(cat.SERVICES, body.key)) errors.key = "Choose a service.";
    else out.key = body.key;
  }
  if ("name" in body) out.name = str(body.name).slice(0, 60);
  if ("mode" in body) {
    if (!["appointment", "enquiry"].includes(body.mode)) errors.mode = "Choose appointment or question.";
    else out.mode = body.mode;
  }
  if ("description" in body) out.description = str(body.description).slice(0, 300);
  for (const k of ["feeMin", "feeMax"]) {
    if (!(k in body)) continue;
    if (body[k] === null || body[k] === "") { out[k] = null; continue; }
    const n = Number(body[k]);
    if (!Number.isFinite(n) || n < 0 || n > 10000000 || Math.round(n) !== n) errors[k] = "Enter the fee in whole rupees.";
    else out[k] = n;
  }
  if (out.feeMin != null && out.feeMax != null && out.feeMax < out.feeMin) errors.feeMax = "The highest fee can't be less than the lowest.";
  for (const k of ["needsReferral", "accepting"]) if (k in body) out[k] = body[k] === true;
  if (Object.keys(errors).length) throw new ApplicationError(400, "VALIDATION_FAILED", Object.values(errors)[0], errors);
  return out;
}

async function addService(user, orgId, deptId, body = {}, { now = Date.now() } = {}) {
  const { org, d } = await loadDepartment(user, orgId, deptId, "departments.manage");
  const data = validateService(body, { creating: true });
  if (data.key === "other" && (data.name || "").length < 2) throw new ApplicationError(400, "VALIDATION_FAILED", "Name the service.", { name: "Name the service." });
  if (data.key !== "other") {
    data.name = "";
    delete data.mode;
  }
  const live = (d.services || []).filter((s) => !s.removedAt);
  if (live.length >= LIMITS.servicesPerDepartment) throw new ApplicationError(409, "TOO_MANY", `A department can list up to ${LIMITS.servicesPerDepartment} services.`);
  if (live.some((s) => s.key === data.key && (data.key !== "other" || s.name.toLowerCase() === data.name.toLowerCase()))) {
    throw new ApplicationError(409, "SERVICE_EXISTS", "This department already lists that service.");
  }
  const service = { accepting: true, availability: "available", availabilityAt: new Date(now), ...data };
  const next = await saveDepartment(d, { $push: { services: service } }, body.revision);
  const added = next.services[next.services.length - 1];
  await activity.record({ organizationId: org._id, branchId: d.branchId, type: "service_added", actor: user, data: { name: cat.serviceLabel(added), department: cat.departmentLabel(d) } });
  await refreshListing(org._id, d.branchId);
  return departmentView(next, { internal: true });
}

function findService(d, serviceId) {
  const s = isId(serviceId) && (d.services || []).find((x) => same(x._id, serviceId) && !x.removedAt);
  if (!s) throw new ApplicationError(404, "NOT_FOUND", "Service not found.");
  return s;
}

async function updateService(user, orgId, deptId, serviceId, body = {}) {
  const { org, d } = await loadDepartment(user, orgId, deptId, "departments.manage");
  const s = findService(d, serviceId);
  const data = validateService(body, { creating: false });
  const merged = { ...s, ...data };
  if (merged.feeMin != null && merged.feeMax != null && merged.feeMax < merged.feeMin) throw new ApplicationError(400, "VALIDATION_FAILED", "The highest fee can't be less than the lowest.", { feeMax: "The highest fee can't be less than the lowest." });
  if (s.key !== "other") {
    delete data.name;
    delete data.mode;
  } else if ("name" in data && data.name.length < 2) throw new ApplicationError(400, "VALIDATION_FAILED", "Name the service.", { name: "Name the service." });
  const set = {};
  for (const [k, val] of Object.entries(data)) set[`services.$[s].${k}`] = val;
  const filter = { _id: d._id, current: true };
  if (body.revision !== undefined && body.revision !== null && body.revision !== "") filter.revision = Number(body.revision);
  const next = await Department.findOneAndUpdate(filter, { $set: set, $inc: { revision: 1 } }, { new: true, arrayFilters: [{ "s._id": s._id }] }).lean();
  if (!next) throw new ApplicationError(409, "STALE", "Someone else changed this department. Reload it.");
  await activity.record({ organizationId: org._id, branchId: d.branchId, type: "service_updated", actor: user, data: { name: cat.serviceLabel({ ...s, ...data }) } });
  await refreshListing(org._id, d.branchId);
  return departmentView(next, { internal: true });
}

async function removeService(user, orgId, deptId, serviceId, body = {}, { now = Date.now() } = {}) {
  const { org, d } = await loadDepartment(user, orgId, deptId, "departments.manage");
  const s = findService(d, serviceId);
  const filter = { _id: d._id, current: true };
  if (body.revision !== undefined && body.revision !== null && body.revision !== "") filter.revision = Number(body.revision);
  const next = await Department.findOneAndUpdate(filter, { $set: { "services.$[s].removedAt": new Date(now), "services.$[s].accepting": false }, $inc: { revision: 1 } }, { new: true, arrayFilters: [{ "s._id": s._id }] }).lean();
  if (!next) throw new ApplicationError(409, "STALE", "Someone else changed this department. Reload it.");
  const closed = await require("./careRequests").closeWhere({ serviceId: s._id, open: true }, "service_removed", { now });
  await activity.record({ organizationId: org._id, branchId: d.branchId, type: "service_removed", actor: user, data: { name: cat.serviceLabel(s), closed } });
  await refreshListing(org._id, d.branchId);
  return departmentView(next, { internal: true });
}

/**
 * How available a service is now. Reception may set this; it never needs the department's
 * revision (the latest report wins, and its time is shown).
 */
async function setServiceAvailability(user, orgId, deptId, serviceId, body = {}, { now = Date.now() } = {}) {
  const { org, d } = await loadDepartment(user, orgId, deptId, "availability.update");
  if (org.status !== "verified") throw new ApplicationError(423, "SUSPENDED", "This hospital is suspended.");
  const s = findService(d, serviceId);
  if (!cat.AVAILABILITY.includes(body.availability)) throw new ApplicationError(400, "VALIDATION_FAILED", "Choose how available it is.", { availability: "Choose how available it is." });
  const note = str(body.note).slice(0, 120);
  const next = await Department.findOneAndUpdate(
    { _id: d._id, current: true, services: { $elemMatch: { _id: s._id, removedAt: null } } },
    { $set: { "services.$.availability": body.availability, "services.$.availabilityNote": note, "services.$.availabilityAt": new Date(now) } },
    { new: true },
  ).lean();
  if (!next) throw new ApplicationError(404, "NOT_FOUND", "Service not found.");
  if (s.availability !== body.availability) {
    await activity.record({ organizationId: org._id, branchId: d.branchId, type: "service_availability", actor: user, data: { name: cat.serviceLabel(s), availability: body.availability } });
  }
  await refreshListing(org._id, d.branchId);
  return departmentView(next, { internal: true });
}

// ---- staff: beds ---------------------------------------------------------------------------

async function setBeds(user, orgId, branchId, body = {}, { now = Date.now() } = {}) {
  const pre = await access(user, orgId, "availability.update");
  if (pre.org.status !== "verified") throw new ApplicationError(423, "SUSPENDED", "This hospital is suspended.");
  const branch = await activeBranch(pre.org, branchId);
  await access(user, orgId, "availability.update", branch._id);
  const me = await require("../../models/userMode").findById(user._id).select("name").lean();
  const errors = {};
  const rows = Array.isArray(body.beds) ? body.beds : null;
  const beds = [];
  if (!rows || rows.length > Object.keys(cat.BEDS).length) errors.beds = "List the beds by type.";
  else {
    const seen = new Set();
    for (const r of rows) {
      const kind = r && r.kind;
      const total = Number(r && r.total);
      const free = Number(r && r.free);
      if (!Object.prototype.hasOwnProperty.call(cat.BEDS, kind) || seen.has(kind)) { errors.beds = "Each bed type can be listed once."; break; }
      seen.add(kind);
      if (!Number.isInteger(total) || total < 0 || total > 5000 || !Number.isInteger(free) || free < 0) { errors[`beds.${kind}`] = "Enter whole numbers."; continue; }
      if (free > total) { errors[`beds.${kind}`] = "Free beds can't be more than the total."; continue; }
      beds.push({ kind, total, free });
    }
  }
  if (Object.keys(errors).length) throw new ApplicationError(400, "VALIDATION_FAILED", Object.values(errors)[0], errors);
  const note = str(body.note).slice(0, 200);
  const set = { beds, note, updatedBy: user._id, updatedByName: (me && me.name) || "", reportedAt: new Date(now) };
  const existing = await Availability.findOne({ branchId: branch._id }).select("revision").lean();
  let next;
  if (!existing) {
    try {
      next = (await Availability.create({ ...set, organizationId: pre.org._id, branchId: branch._id, revision: 1 })).toObject();
    } catch (err) {
      if (err && err.code === 11000) throw new ApplicationError(409, "STALE", "Someone else just reported the beds. Reload them.");
      throw err;
    }
  } else {
    const filter = { _id: existing._id };
    if (body.revision !== undefined && body.revision !== null && body.revision !== "") filter.revision = Number(body.revision);
    next = await Availability.findOneAndUpdate(filter, { $set: set, $inc: { revision: 1 } }, { new: true }).lean();
    if (!next) throw new ApplicationError(409, "STALE", "Someone else just reported the beds. Reload them.");
  }
  await activity.record({ organizationId: pre.org._id, branchId: branch._id, type: "beds_reported", actor: user, data: { free: beds.reduce((a, b) => a + b.free, 0) } });
  await refreshListing(pre.org._id, branch._id);
  return bedsView(next, now);
}

// ---- public --------------------------------------------------------------------------------

/**
 * What anyone sees about a hospital listing: its departments and services (fees, referral,
 * availability) and free beds. Older listings answer `bookable: false` with nothing more.
 */
async function publicCare(listingId, { now = Date.now() } = {}) {
  if (!isId(listingId)) throw new ApplicationError(404, "NOT_FOUND", "Hospital not found.");
  const Hospital = require("../../models/hospitalModel");
  const l = await Hospital.findById(listingId).select("organizationId branchId isVerified isSuspended name phone").lean();
  if (!l || l.isVerified !== true || l.isSuspended === true) throw new ApplicationError(404, "NOT_FOUND", "Hospital not found.");
  const hospital = { name: l.name, phone: l.phone };
  if (!l.organizationId || !l.branchId) return { hospital, bookable: false, departments: [], beds: null, staleHours: LIMITS.staleHours };
  const [depts, avail, org] = await Promise.all([
    Department.find({ branchId: l.branchId, current: true }).sort({ key: 1, name: 1 }).lean(),
    Availability.findOne({ branchId: l.branchId }).lean(),
    Organization.findById(l.organizationId).select("status type").lean(),
  ]);
  const open = !!org && org.status === "verified";
  return {
    hospital,
    bookable: open,
    departments: depts.map((d) => departmentView(d)).filter((d) => d.services.length || d.phone),
    beds: avail ? { ...bedsView(avail, now), revision: undefined, updatedByName: undefined } : null,
    staleHours: LIMITS.staleHours,
  };
}

/** Counts for the dashboard and oversight. */
async function careSummary(orgId, branchIds = null, { now = Date.now() } = {}) {
  const f = { organizationId: orgId, current: true };
  const a = { organizationId: orgId };
  if (branchIds && branchIds.length) {
    f.branchId = { $in: branchIds };
    a.branchId = { $in: branchIds };
  }
  const [depts, avail, branches] = await Promise.all([
    Department.find(f).select("branchId services").lean(),
    Availability.find(a).select("branchId beds reportedAt").lean(),
    Branch.find({ organizationId: orgId, status: "active", ...(branchIds && branchIds.length ? { _id: { $in: branchIds } } : {}) }).select("_id").lean(),
  ]);
  const services = depts.flatMap((d) => (d.services || []).filter((s) => !s.removedAt));
  const reported = avail.filter((x) => x.reportedAt);
  return {
    departments: depts.length,
    services: services.length,
    accepting: services.filter((s) => s.accepting && s.availability !== "unavailable").length,
    unavailable: services.filter((s) => s.availability === "unavailable").length,
    bedsTotal: avail.reduce((n, x) => n + (x.beds || []).reduce((m, b) => m + b.total, 0), 0),
    bedsFree: avail.reduce((n, x) => n + (x.beds || []).reduce((m, b) => m + b.free, 0), 0),
    branchesWithoutDepartments: branches.filter((b) => !depts.some((d) => same(d.branchId, b._id))).length,
    bedsNotReported: branches.filter((b) => !reported.some((x) => same(x.branchId, b._id))).length,
    bedsStale: reported.filter((x) => branches.some((b) => same(b._id, x.branchId)) && stale(x.reportedAt, now)).length,
  };
}

module.exports = {
  LIMITS,
  access,
  overview,
  addDepartment,
  updateDepartment,
  removeDepartment,
  addService,
  updateService,
  removeService,
  setServiceAvailability,
  setBeds,
  listingFacts,
  publicCare,
  careSummary,
  departmentView,
  serviceView,
  bedsView,
};
