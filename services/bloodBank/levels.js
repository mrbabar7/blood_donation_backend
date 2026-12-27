// What the public sees of a branch's stock: a level per blood group (good, some, low, out),
// never a number. It is worked out from the bags that are free to give right now, and kept
// on the branch's public listing so that search stays quick.
const mongoose = require("mongoose");
const Unit = require("../../models/bloodUnitModel");
const Operation = require("../../models/bloodStockOperationModel");
const BloodBank = require("../../models/bankModel");
const { BLOOD_GROUPS } = require("../../models/bloodBatchModel");
const { DAY, EXPIRING_DAYS } = require("./rules");
const { clearDirectoryCaches } = require("../organizations/listing");

// Free bags of whole blood and red cells behind each level: what a patient can be given.
const LEVELS = Object.freeze({ low: 1, medium: 5, high: 15 });
const PUBLIC_COMPONENTS = ["whole_blood", "red_cells"];

const oids = (ids) => ids.map((id) => new mongoose.Types.ObjectId(String(id)));
const levelFor = (units) => ["high", "medium", "low"].find((l) => units >= LEVELS[l]) || "none";

/** Free bags that count towards the level per blood group: branch id -> { "O+": 3 }. */
async function freeByGroup(branchIds, now = Date.now()) {
  const rows = await Unit.aggregate([
    { $match: { branchId: { $in: oids(branchIds) }, state: "free", component: { $in: PUBLIC_COMPONENTS }, expiresAt: { $gt: new Date(now) } } },
    { $group: { _id: { b: "$branchId", g: "$bloodGroup" }, n: { $sum: 1 } } },
  ]);
  const out = new Map(branchIds.map((id) => [String(id), {}]));
  for (const r of rows) out.get(String(r._id.b))[r._id.g] = r.n;
  return out;
}

/** The level of each component and blood group a branch has free, in a fixed order. */
async function levelsOf(branchId, now) {
  const rows = await Unit.aggregate([
    { $match: { branchId: oids([branchId])[0], state: "free", expiresAt: { $gt: new Date(now) } } },
    { $group: { _id: { component: "$component", bloodGroup: "$bloodGroup" }, n: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
  return rows.map((r) => ({ component: r._id.component, bloodGroup: r._id.bloodGroup, level: levelFor(r.n) }));
}

/** Free bags of any component that expire within EXPIRING_DAYS: branch id -> number. */
async function expiringByBranch(branchIds, now = Date.now()) {
  const rows = await Unit.aggregate([
    { $match: { branchId: { $in: oids(branchIds) }, state: "free", expiresAt: { $gt: new Date(now), $lte: new Date(now + EXPIRING_DAYS * DAY) } } },
    { $group: { _id: "$branchId", n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.n]));
}

/**
 * Brings one listing in line with the branch's bags. Two changes can finish at the same
 * moment, so it saves only if nobody else did since it started counting, and counts again
 * otherwise. The last one to save has therefore seen both changes.
 */
async function publish(branchId, { now = Date.now() } = {}) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const listing = await BloodBank.findOne({ branchId }).select("stock levels stockUpdatedAt stockRevision").lean();
    if (!listing) return false; // not approved yet
    const free = (await freeByGroup([branchId], now)).get(String(branchId));
    const levels = await levelsOf(branchId, now);
    // Bags that expired by themselves don't mean that anyone looked at the stock.
    const last = await Operation.findOne({ branchId, actorType: "user" }).sort({ at: -1, _id: -1 }).select("at").lean();
    const stock = BLOOD_GROUPS.map((g) => ({ bloodGroup: g, level: levelFor(free[g] || 0) }));
    const at = last ? last.at : null;
    const before = new Map((listing.stock || []).map((s) => [s.bloodGroup, s.level]));
    const line = (l) => `${l.component} ${l.bloodGroup} ${l.level}`;
    const changed =
      before.size !== stock.length || stock.some((s) => s.level !== before.get(s.bloodGroup)) ||
      levels.map(line).join() !== (listing.levels || []).map(line).join();
    if (!changed && +(listing.stockUpdatedAt || 0) === +(at || 0)) return true;
    const revision = listing.stockRevision || 0;
    const saved = await BloodBank.updateOne(
      { _id: listing._id, stockRevision: revision || { $in: [0, null] } },
      { $set: { stock, levels, stockUpdatedAt: at, stockRevision: revision + 1 } },
    );
    if (saved.matchedCount) {
      if (changed) clearDirectoryCaches();
      return true;
    }
  }
  return false; // others keep changing it, and each of them publishes too
}

// ---- after a transaction ------------------------------------------------------------------

const touched = new WeakMap(); // session -> branches whose bags it changed

function touch(session, branchId) {
  if (!touched.has(session)) touched.set(session, new Set());
  touched.get(session).add(String(branchId));
}

/** Called once the transaction is saved. A failure here can't undo the action: refresh() repairs it. */
async function publishTouched(session) {
  for (const branchId of touched.get(session) || []) {
    try {
      await publish(branchId);
    } catch (err) {
      console.error("[blood-bank] public stock levels not updated yet:", err.message);
    }
  }
}

/** Every listing the public can see, in case an update was missed. */
async function refresh({ now = Date.now() } = {}) {
  let done = 0;
  for (const l of await BloodBank.find({ ...(await require("./oldRecords").publicFilter()), branchId: { $ne: null } }).select("branchId").lean()) {
    if (await publish(l.branchId, { now })) done += 1;
  }
  return done;
}

module.exports = { LEVELS, PUBLIC_COMPONENTS, levelFor, freeByGroup, expiringByBranch, publish, touch, publishTouched, refresh };
