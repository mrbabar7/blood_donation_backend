// Blood inventory of verified blood banks (F6). Stock is kept in batches (lots) per
// branch, blood group and component, each with its collection and expiry dates; every
// change is a movement with who made it. The public listing shows only a level per blood
// group (good, some, low, out), worked out from units that can still be used.
const mongoose = require("mongoose");
const Lot = require("../../models/inventoryLotModel");
const Movement = require("../../models/inventoryMovementModel");
const Branch = require("../../models/organizationBranchModel");
const BloodBank = require("../../models/bankModel");
const members = require("./members");
const activity = require("./activity");
const v = require("./validation");
const { ApplicationError } = require("./applications");

const { COMPONENTS, BLOOD_GROUPS, SOURCES } = Lot;
const { DISCARD_REASONS } = Movement;
const DAY = 24 * 3600 * 1000;
const isId = (x) => mongoose.isValidObjectId(x);
const nameOf = (u) => String((u && u.name) || "Someone");

// Longest storage allowed from collection, in days (WHO and PBTA practice). Used to catch
// typing mistakes in dates, not to replace the bag label.
const SHELF_LIFE_DAYS = Object.freeze({ whole_blood: 35, red_cells: 42, platelets: 7, plasma: 365, cryo: 365 });
// Units of whole blood and red cells per blood group behind each public level.
const LEVELS = Object.freeze({ low: 1, medium: 5, high: 15 });
const EXPIRING_DAYS = 3;
// Components that count towards the public level: what a seeker can be transfused with.
const PUBLIC_COMPONENTS = ["whole_blood", "red_cells"];

const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

function levelFor(units) {
  if (units >= LEVELS.high) return "high";
  if (units >= LEVELS.medium) return "medium";
  if (units >= LEVELS.low) return "low";
  return "none";
}

/** A usable lot: available, with units, and not past its expiry date. */
const usableFilter = (today) => ({ status: "available", units: { $gt: 0 }, expiresOn: { $gt: today } });

async function access(user, orgId, permission, branchId) {
  if (branchId !== undefined && branchId !== null && !isId(branchId)) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  const ctx = await members.requireOrgPermission(user._id, orgId, permission, { branchId: branchId || null });
  let branch = null;
  if (branchId) {
    branch = await Branch.findOne({ _id: branchId, organizationId: ctx.org._id }).lean();
    if (!branch) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
    if (permission === "inventory.update" && branch.status !== "active") throw new ApplicationError(409, "BRANCH_NOT_ACTIVE", "This branch isn't active.");
  }
  return { ...ctx, branch };
}

async function record(lot, type, units, user, extra = {}) {
  return Movement.create({
    organizationId: lot.organizationId,
    branchId: lot.branchId,
    lotId: lot._id,
    type,
    bloodGroup: lot.bloodGroup,
    component: lot.component,
    units,
    actorType: user ? "user" : "system",
    actorId: user ? user._id : null,
    actorName: user ? nameOf(user) : "",
    ...extra,
  });
}

/**
 * Recomputes the public stock levels of one branch's listing from its usable units.
 * Called after every movement; also by the daily job once lots expire.
 */
async function syncLevels(branchId, { now = Date.now() } = {}) {
  const today = v.pktToday(now);
  const rows = await Lot.aggregate([
    { $match: { branchId: new mongoose.Types.ObjectId(String(branchId)), component: { $in: PUBLIC_COMPONENTS }, ...usableFilter(today) } },
    { $group: { _id: "$bloodGroup", units: { $sum: "$units" } } },
  ]);
  const stock = BLOOD_GROUPS.map((g) => ({ bloodGroup: g, level: levelFor((rows.find((r) => r._id === g) || {}).units || 0) }));
  await BloodBank.updateOne({ branchId }, { $set: { stock, stockUpdatedAt: new Date(now) } });
  require("./listing").clearDirectoryCaches();
  return stock;
}

function lotView(l, today) {
  return {
    id: String(l._id),
    branchId: String(l.branchId),
    bloodGroup: l.bloodGroup,
    component: l.component,
    units: l.units,
    initialUnits: l.initialUnits,
    collectedOn: l.collectedOn,
    expiresOn: l.expiresOn,
    daysLeft: Math.round((Date.parse(`${l.expiresOn}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY),
    reference: l.reference,
    source: l.source,
    status: l.status === "available" && l.expiresOn <= today ? "expired" : l.status,
    revision: l.revision,
    createdAt: l.createdAt,
  };
}

// ---- reading -----------------------------------------------------------------------------

/** Counts per branch, blood group and component, with what expires soon. */
async function summary(user, orgId, { branchId = null, now = Date.now() } = {}) {
  const { membership, org } = await access(user, orgId, "inventory.view", branchId);
  const today = v.pktToday(now);
  const soon = addDays(today, EXPIRING_DAYS);
  const all = await Branch.find({ organizationId: org._id, status: "active" }).sort({ isMain: -1, createdAt: 1 }).lean();
  const branches = all.filter((b) => members.coversBranch(membership, b._id) && (!branchId || String(b._id) === String(branchId)));
  const ids = branches.map((b) => b._id);
  const [rows, expiring, lastMoves, listings, counted] = await Promise.all([
    Lot.aggregate([
      { $match: { branchId: { $in: ids }, ...usableFilter(today) } },
      { $group: { _id: { b: "$branchId", g: "$bloodGroup", c: "$component" }, units: { $sum: "$units" } } },
    ]),
    Lot.aggregate([
      { $match: { branchId: { $in: ids }, ...usableFilter(today), expiresOn: { $gt: today, $lte: soon } } },
      { $group: { _id: "$branchId", units: { $sum: "$units" }, lots: { $sum: 1 } } },
    ]),
    Movement.aggregate([{ $match: { branchId: { $in: ids } } }, { $group: { _id: "$branchId", at: { $max: "$createdAt" } } }]),
    BloodBank.find({ branchId: { $in: ids } }).select("branchId stock stockUpdatedAt").lean(),
    Lot.distinct("branchId", { branchId: { $in: ids } }),
  ]);
  return {
    components: COMPONENTS,
    bloodGroups: BLOOD_GROUPS,
    levels: LEVELS,
    expiringDays: EXPIRING_DAYS,
    canUpdate: members.roleCan(membership.role, "inventory.update") && org.status === "verified",
    branches: branches.map((b) => {
      const mine = rows.filter((r) => String(r._id.b) === String(b._id));
      const counts = BLOOD_GROUPS.map((g) => {
        const byComponent = Object.fromEntries(COMPONENTS.map((c) => [c, (mine.find((r) => r._id.g === g && r._id.c === c) || {}).units || 0]));
        const publicUnits = PUBLIC_COMPONENTS.reduce((a, c) => a + byComponent[c], 0);
        return { bloodGroup: g, byComponent, level: levelFor(publicUnits) };
      });
      const exp = expiring.find((e) => String(e._id) === String(b._id));
      const last = lastMoves.find((m) => String(m._id) === String(b._id));
      const listing = listings.find((l) => String(l.branchId) === String(b._id));
      return {
        // "units": levels follow counted batches. "levels": set by hand (no batches yet).
        mode: counted.some((x) => String(x) === String(b._id)) ? "units" : "levels",
        listed: !!listing,
        publicStock: BLOOD_GROUPS.map((g) => ({ bloodGroup: g, level: ((listing && listing.stock) || []).find((x) => x.bloodGroup === g)?.level || "none" })),
        stockUpdatedAt: listing ? listing.stockUpdatedAt : null,
        id: String(b._id),
        name: b.name,
        isMain: !!b.isMain,
        counts,
        totalUnits: mine.reduce((a, r) => a + r.units, 0),
        expiringSoon: exp ? { units: exp.units, lots: exp.lots } : { units: 0, lots: 0 },
        lastMovementAt: last ? last.at : null,
      };
    }),
  };
}

async function lots(user, orgId, { branchId, bloodGroup, component, status = "available", page = 1, now = Date.now() } = {}) {
  const { membership, org } = await access(user, orgId, "inventory.view", branchId || null);
  const today = v.pktToday(now);
  const filter = { organizationId: org._id };
  if (branchId) filter.branchId = branchId;
  else if ((membership.branchIds || []).length) filter.branchId = { $in: membership.branchIds };
  if (BLOOD_GROUPS.includes(bloodGroup)) filter.bloodGroup = bloodGroup;
  if (COMPONENTS.includes(component)) filter.component = component;
  if (status === "available") Object.assign(filter, usableFilter(today));
  else if (status === "expired") Object.assign(filter, { $or: [{ status: "expired" }, { status: "available", units: { $gt: 0 }, expiresOn: { $lte: today } }] });
  else if (["depleted", "discarded"].includes(status)) filter.status = status;
  const p = Math.max(1, Number(page) || 1);
  const [items, total] = await Promise.all([
    Lot.find(filter).sort({ expiresOn: 1, createdAt: 1 }).skip((p - 1) * 50).limit(50).lean(),
    Lot.countDocuments(filter),
  ]);
  return { items: items.map((l) => lotView(l, today)), total, page: p, limit: 50 };
}

async function movements(user, orgId, { branchId = null, before = null, limit = 30 } = {}) {
  const { membership, org } = await access(user, orgId, "inventory.view", branchId);
  const filter = { organizationId: org._id };
  if (branchId) filter.branchId = branchId;
  else if ((membership.branchIds || []).length) filter.branchId = { $in: membership.branchIds };
  if (before && isId(before)) {
    const last = await Movement.findById(before).select("createdAt").lean();
    if (last) filter.$or = [{ createdAt: { $lt: last.createdAt } }, { createdAt: last.createdAt, _id: { $lt: last._id } }];
  }
  const n = Math.min(100, Math.max(1, Number(limit) || 30));
  const rows = await Movement.find(filter).sort({ createdAt: -1, _id: -1 }).limit(n + 1).lean();
  return {
    items: rows.slice(0, n).map((m) => ({
      id: String(m._id),
      branchId: String(m.branchId),
      lotId: String(m.lotId),
      type: m.type,
      bloodGroup: m.bloodGroup,
      component: m.component,
      units: m.units,
      reason: m.reason,
      note: m.note,
      actorName: m.actorName,
      at: m.createdAt,
    })),
    hasMore: rows.length > n,
  };
}

// ---- changing stock -----------------------------------------------------------------------

function validateLot(body, now) {
  const errors = {};
  const today = v.pktToday(now);
  const bloodGroup = String(body.bloodGroup || "");
  const component = String(body.component || "");
  const units = Number(body.units);
  if (!BLOOD_GROUPS.includes(bloodGroup)) errors.bloodGroup = "Choose a blood group.";
  if (!COMPONENTS.includes(component)) errors.component = "Choose a component.";
  if (!Number.isInteger(units) || units < 1 || units > 200) errors.units = "Enter between 1 and 200 units.";
  const collectedOn = v.parseDay(body.collectedOn);
  const expiresOn = v.parseDay(body.expiresOn);
  if (!collectedOn) errors.collectedOn = "Enter the collection date.";
  else if (collectedOn > today) errors.collectedOn = "The collection date can't be in the future.";
  if (!expiresOn) errors.expiresOn = "Enter the expiry date from the bag label.";
  else if (expiresOn <= today) errors.expiresOn = "These units have already expired.";
  if (collectedOn && expiresOn && !errors.component) {
    if (expiresOn <= collectedOn) errors.expiresOn = "The expiry date must be after the collection date.";
    else if (expiresOn > addDays(collectedOn, SHELF_LIFE_DAYS[component] + 1)) {
      errors.expiresOn = `That is longer than this component can be stored (${SHELF_LIFE_DAYS[component]} days). Check the dates.`;
    }
  }
  const reference = typeof body.reference === "string" ? body.reference.trim().slice(0, 60) : "";
  const source = SOURCES.includes(body.source) && body.source !== "transfer_in" ? body.source : "donation";
  if (Object.keys(errors).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", errors);
  return { bloodGroup, component, units, collectedOn, expiresOn, reference, source };
}

async function receive(user, orgId, body = {}, { now = Date.now() } = {}) {
  if (!body.branchId) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { branchId: "Choose a branch." });
  const { org, branch } = await access(user, orgId, "inventory.update", body.branchId);
  const data = validateLot(body, now);
  let lot;
  try {
    lot = await Lot.create({ ...data, initialUnits: data.units, organizationId: org._id, branchId: branch._id, createdBy: user._id });
  } catch (err) {
    if (err && err.code === 11000) throw new ApplicationError(409, "DUPLICATE_REFERENCE", "A batch with this reference is already in stock at this branch.", { reference: "Already in stock." });
    throw err;
  }
  await record(lot, "received", data.units, user, { reason: data.source });
  await afterChange(org, branch._id, user, "inventory_received", { bloodGroup: data.bloodGroup, component: data.component, units: data.units }, now);
  return lotView(lot.toObject(), v.pktToday(now));
}

async function loadLot(user, orgId, lotId) {
  if (!isId(lotId)) throw new ApplicationError(404, "NOT_FOUND", "Batch not found.");
  const ctxOrg = await members.requireOrgPermission(user._id, orgId, "inventory.update");
  const lot = await Lot.findOne({ _id: lotId, organizationId: ctxOrg.org._id }).lean();
  if (!lot) throw new ApplicationError(404, "NOT_FOUND", "Batch not found.");
  const ctx = await access(user, orgId, "inventory.update", lot.branchId);
  return { ...ctx, lot };
}

/**
 * Takes units out of a lot, only if they are still there (two people issuing the last
 * unit at once: one succeeds, the other is told). Returns the updated lot.
 */
async function takeUnits(lot, n, { allowExpired = false, now = Date.now() } = {}) {
  const today = v.pktToday(now);
  const filter = { _id: lot._id, status: "available", units: { $gte: n } };
  if (!allowExpired) filter.expiresOn = { $gt: today };
  const next = await Lot.findOneAndUpdate(filter, { $inc: { units: -n, revision: 1 } }, { new: true }).lean();
  if (!next) {
    const fresh = await Lot.findById(lot._id).lean();
    if (fresh && fresh.status === "available" && fresh.expiresOn <= today && !allowExpired) throw new ApplicationError(409, "LOT_EXPIRED", "These units have expired. Discard them instead.");
    throw new ApplicationError(409, "NOT_ENOUGH_UNITS", `Only ${fresh ? fresh.units : 0} unit(s) left in this batch.`, { units: "More than what's left." });
  }
  if (next.units === 0) await Lot.updateOne({ _id: next._id, units: 0, status: "available" }, { $set: { status: "depleted" } });
  return next;
}

function unitsOf(body) {
  const n = Number(body.units);
  if (!Number.isInteger(n) || n < 1 || n > 200) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { units: "Enter a whole number of units." });
  return n;
}

async function issue(user, orgId, lotId, body = {}, { now = Date.now() } = {}) {
  const { org, lot } = await loadLot(user, orgId, lotId);
  const n = unitsOf(body);
  const next = await takeUnits(lot, n, { now });
  await record(lot, "issued", -n, user, { note: String(body.note || "").slice(0, 300), reservationId: isId(body.reservationId) ? body.reservationId : null });
  await afterChange(org, lot.branchId, user, "inventory_issued", { bloodGroup: lot.bloodGroup, component: lot.component, units: n }, now);
  return lotView(await Lot.findById(next._id).lean(), v.pktToday(now));
}

async function discard(user, orgId, lotId, body = {}, { now = Date.now() } = {}) {
  const { org, lot } = await loadLot(user, orgId, lotId);
  const n = unitsOf(body);
  const reason = String(body.reason || "");
  if (!DISCARD_REASONS.includes(reason)) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { reason: "Say why the units are discarded." });
  const note = String(body.note || "").trim().slice(0, 300);
  if (reason === "other" && note.length < 5) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { note: "Describe the reason." });
  const next = await takeUnits(lot, n, { allowExpired: true, now });
  if (next.units === 0) await Lot.updateOne({ _id: next._id, units: 0 }, { $set: { status: "discarded" } });
  await record(lot, "discarded", -n, user, { reason, note });
  await afterChange(org, lot.branchId, user, "inventory_discarded", { bloodGroup: lot.bloodGroup, component: lot.component, units: n, reason }, now);
  return lotView(await Lot.findById(next._id).lean(), v.pktToday(now));
}

/** Sets a lot's count after a physical count. Needs the revision the counter saw. */
async function count(user, orgId, lotId, body = {}, { now = Date.now() } = {}) {
  const { org, lot } = await loadLot(user, orgId, lotId);
  const n = Number(body.units);
  if (!Number.isInteger(n) || n < 0 || n > lot.initialUnits) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { units: `Enter a count from 0 to ${lot.initialUnits}.` });
  const note = String(body.note || "").trim().slice(0, 300);
  if (note.length < 5) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { note: "Say why the count changed." });
  if (lot.status !== "available") throw new ApplicationError(409, "NOT_AVAILABLE", "This batch is no longer in stock.");
  const filter = { _id: lot._id, status: "available" };
  if (body.revision !== undefined) filter.revision = Number(body.revision);
  const next = await Lot.findOneAndUpdate(filter, { $set: { units: n, ...(n === 0 ? { status: "depleted" } : {}) }, $inc: { revision: 1 } }, { new: true }).lean();
  if (!next) throw new ApplicationError(409, "STALE", "This batch changed since you opened it. Reload it.");
  const diff = n - lot.units;
  if (diff !== 0) {
    await record(lot, "counted", diff, user, { note });
    await afterChange(org, lot.branchId, user, "inventory_counted", { bloodGroup: lot.bloodGroup, component: lot.component, units: diff }, now);
  }
  return lotView(next, v.pktToday(now));
}

/** Moves units to another branch of the same organization, keeping their dates. */
async function transfer(user, orgId, lotId, body = {}, { now = Date.now() } = {}) {
  const { org, lot } = await loadLot(user, orgId, lotId);
  const n = unitsOf(body);
  if (!isId(body.toBranchId) || String(body.toBranchId) === String(lot.branchId)) {
    throw new ApplicationError(400, "INVALID", "Some details need fixing.", { toBranchId: "Choose another branch." });
  }
  const { branch: to } = await access(user, orgId, "inventory.update", body.toBranchId);
  await takeUnits(lot, n, { now });
  const moved = await Lot.create({
    organizationId: org._id,
    branchId: to._id,
    bloodGroup: lot.bloodGroup,
    component: lot.component,
    units: n,
    initialUnits: n,
    collectedOn: lot.collectedOn,
    expiresOn: lot.expiresOn,
    reference: "",
    source: "transfer_in",
    createdBy: user._id,
  });
  await record(lot, "transfer_out", -n, user, { relatedBranchId: to._id });
  await record(moved, "transfer_in", n, user, { relatedBranchId: lot.branchId });
  await afterChange(org, lot.branchId, user, "inventory_transferred", { bloodGroup: lot.bloodGroup, component: lot.component, units: n, toBranch: to.name }, now);
  await syncLevels(to._id, { now });
  return { from: lotView(await Lot.findById(lot._id).lean(), v.pktToday(now)), to: lotView(moved.toObject(), v.pktToday(now)) };
}

async function afterChange(org, branchId, user, type, data, now) {
  await syncLevels(branchId, { now });
  await activity.record({ organizationId: org._id, branchId, type, actor: user, data });
}

/**
 * For branches that don't count units: sets the public level of each blood group by hand
 * (what the old owner-only stock screen did, now for every member allowed to update
 * inventory). Once a branch records batches, its levels follow the counted units.
 */
async function setLevels(user, orgId, body = {}, { now = Date.now() } = {}) {
  if (!body.branchId) throw new ApplicationError(400, "INVALID", "Some details need fixing.", { branchId: "Choose a branch." });
  const { org, branch } = await access(user, orgId, "inventory.update", body.branchId);
  if (await usesInventory(branch._id)) throw new ApplicationError(409, "USES_INVENTORY", "This branch counts units, so its levels follow its stock.");
  const given = Array.isArray(body.stock) ? body.stock : [];
  const allowed = ["high", "medium", "low", "none"];
  const stock = BLOOD_GROUPS.map((g) => {
    const row = given.find((x) => x && x.bloodGroup === g);
    return { bloodGroup: g, level: row && allowed.includes(row.level) ? row.level : "none" };
  });
  if (given.some((x) => !x || !BLOOD_GROUPS.includes(x.bloodGroup) || !allowed.includes(x.level))) {
    throw new ApplicationError(400, "INVALID", "Some details need fixing.", { stock: "Choose a level for each blood group." });
  }
  const res = await BloodBank.updateOne({ branchId: branch._id, organizationId: org._id }, { $set: { stock, stockUpdatedAt: new Date(now) } });
  if (!res.matchedCount) throw new ApplicationError(409, "NOT_LISTED", "This branch has no listing yet.");
  require("./listing").clearDirectoryCaches();
  await activity.record({
    organizationId: org._id,
    branchId: branch._id,
    type: "stock_updated",
    actor: user,
    data: { low: stock.filter((x) => x.level === "low" || x.level === "none").map((x) => x.bloodGroup) },
  });
  return { branchId: String(branch._id), stock, stockUpdatedAt: new Date(now) };
}

// ---- daily job ------------------------------------------------------------------------------

/** Marks lots past their expiry date as expired and updates the public levels. */
async function expireLots({ now = Date.now(), limit = 2000 } = {}) {
  const today = v.pktToday(now);
  const due = await Lot.find({ status: "available", units: { $gt: 0 }, expiresOn: { $lte: today } }).limit(limit).lean();
  const branches = new Set();
  for (const lot of due) {
    const done = await Lot.findOneAndUpdate({ _id: lot._id, status: "available" }, { $set: { status: "expired" }, $inc: { revision: 1 } });
    if (!done) continue;
    await record(lot, "expired", -lot.units, null, { reason: "expired" });
    branches.add(String(lot.branchId));
  }
  for (const b of branches) await syncLevels(b, { now });
  return { expired: due.length, branches: branches.size };
}

/** For the dashboard: units expiring within EXPIRING_DAYS per branch. */
async function expiringByBranch(branchIds, { now = Date.now() } = {}) {
  const today = v.pktToday(now);
  const rows = await Lot.aggregate([
    { $match: { branchId: { $in: branchIds }, ...usableFilter(today), expiresOn: { $gt: today, $lte: addDays(today, EXPIRING_DAYS) } } },
    { $group: { _id: "$branchId", units: { $sum: "$units" } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.units]));
}

/** Whether a branch keeps stock through inventory (then levels can't be typed by hand). */
async function usesInventory(branchId) {
  return !!(await Lot.exists({ branchId }));
}

module.exports = {
  SHELF_LIFE_DAYS,
  LEVELS,
  EXPIRING_DAYS,
  PUBLIC_COMPONENTS,
  levelFor,
  summary,
  lots,
  movements,
  receive,
  issue,
  discard,
  count,
  transfer,
  takeUnits,
  syncLevels,
  setLevels,
  expireLots,
  expiringByBranch,
  usesInventory,
};
