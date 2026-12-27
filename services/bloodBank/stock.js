// What blood bank staff do with their stock, and what they see. Permissions are the existing
// ones (inventory.view, inventory.update), checked on every call and limited to the
// person's branches. Holding and handing over belong to a blood request: holds.js.
const mongoose = require("mongoose");
const Batch = require("../../models/bloodBatchModel");
const Unit = require("../../models/bloodUnitModel");
const Ledger = require("../../models/bloodLedgerModel");
const Operation = require("../../models/bloodStockOperationModel");
const Check = require("../../models/bloodStockCheckModel");
const Branch = require("../../models/organizationBranchModel");
const members = require("../organizations/members");
const activity = require("../organizations/activity");
const { ApplicationError } = require("../organizations/applications");
const { once, run } = require("./transaction");
const { open, stockChanged } = require("./action");
const rules = require("./rules");

const { BLOOD_GROUPS, COMPONENTS, SOURCES } = Batch;
const { MAX_UNITS, DAY, EXPIRING_DAYS, DISCARD_REASONS, invalid, text, isExpired, shownState } = rules;
const PAGE = 20;
const isId = (x) => mongoose.isValidObjectId(x);
const notFound = (what) => new ApplicationError(404, "NOT_FOUND", `${what} not found.`);

// ---- who may do it ------------------------------------------------------------------------

async function access(user, orgId, permission, branchId) {
  if (branchId && !isId(branchId)) throw notFound("Branch");
  const ctx = await members.requireOrgPermission(user._id, orgId, permission, { branchId: branchId || null });
  let branch = null;
  if (branchId) {
    branch = await Branch.findOne({ _id: branchId, organizationId: ctx.org._id }).lean();
    if (!branch || !["active", "closed"].includes(branch.status)) throw notFound("Branch");
    if (permission === "inventory.update" && branch.status !== "active") throw new ApplicationError(409, "BRANCH_NOT_ACTIVE", "This branch isn't active.");
  }
  return { ...ctx, branch };
}

/** The batch, once the person is known to be allowed `permission` at its branch. */
async function batchFor(user, orgId, batchId, permission) {
  const { org } = await members.requireOrgPermission(user._id, orgId, permission);
  const batch = isId(batchId) ? await Batch.findOne({ _id: batchId, organizationId: org._id }).lean() : null;
  if (!batch) throw notFound("Batch");
  return { ...(await access(user, orgId, permission, batch.branchId)), batch };
}

// ---- views --------------------------------------------------------------------------------

const noCounts = () => Object.fromEntries(Unit.STATES.map((s) => [s, 0]));

const batchView = (b, counts) => ({
  id: String(b._id), branchId: String(b.branchId), bloodGroup: b.bloodGroup, component: b.component, unitsReceived: b.unitsReceived,
  collectedOn: b.collectedOn, expiresOn: b.expiresOn, expiresTime: b.expiresTime || "", expiresAt: b.expiresAt,
  reference: b.reference, source: b.source, sourceName: b.sourceName, note: b.note, receivedAt: b.createdAt, counts,
});

const unitView = (u, now) => ({
  id: String(u._id), number: u.number, bagNumber: u.bagNumber || "", state: shownState(u, now), stateAt: u.stateAt, reason: u.reason || "", expiresAt: u.expiresAt,
});

const operationView = (o) => ({
  id: String(o._id), type: o.type, units: o.units, bloodGroup: o.bloodGroup, component: o.component, batchId: o.batchId ? String(o.batchId) : null,
  otherBranchId: o.otherBranchId ? String(o.otherBranchId) : null, reason: o.reason, note: o.note, by: o.actorName, byStaff: o.actorType === "user", at: o.at,
});

/** The state people see, inside a database query. */
const shown = (now) => ({
  $cond: [{ $and: [{ $in: ["$state", ["testing", "free"]] }, { $lte: ["$expiresAt", new Date(now)] }] }, "expired", "$state"],
});

/** Bags per state for each batch. Always counted from the bags. */
async function countsOf(batchIds, now, session = null) {
  const rows = await Unit.aggregate([
    { $match: { batchId: { $in: batchIds } } },
    { $group: { _id: { batch: "$batchId", state: shown(now) }, n: { $sum: 1 } } },
  ]).session(session);
  const out = new Map(batchIds.map((id) => [String(id), noCounts()]));
  for (const r of rows) out.get(String(r._id.batch))[r._id.state] = r.n;
  return out;
}

const viewOne = async (batch, now, session) => batchView(batch, (await countsOf([batch._id], now, session)).get(String(batch._id)));

// ---- reading ------------------------------------------------------------------------------

/** Exact counts per branch, blood group and component. Staff only. */
async function overview(user, orgId, { branchId = null, now = Date.now() } = {}) {
  const { membership, org } = await access(user, orgId, "inventory.view", branchId);
  const all = await Branch.find({ organizationId: org._id, status: "active" }).sort({ isMain: -1, createdAt: 1 }).lean();
  const branches = all.filter((b) => members.coversBranch(membership, b._id) && (!branchId || String(b._id) === String(branchId)));
  const ids = branches.map((b) => b._id);
  const soon = new Date(now + EXPIRING_DAYS * DAY);
  const [rows, changes, checks] = await Promise.all([
    Unit.aggregate([
      { $match: { branchId: { $in: ids }, state: { $in: ["testing", "free", "held"] } } },
      { $project: { branchId: 1, bloodGroup: 1, component: 1, expiresAt: 1, state: shown(now) } },
      { $match: { state: { $ne: "expired" } } },
      {
        $group: {
          _id: { b: "$branchId", g: "$bloodGroup", c: "$component" },
          testing: { $sum: { $cond: [{ $eq: ["$state", "testing"] }, 1, 0] } },
          free: { $sum: { $cond: [{ $eq: ["$state", "free"] }, 1, 0] } },
          held: { $sum: { $cond: [{ $eq: ["$state", "held"] }, 1, 0] } },
          expiringSoon: { $sum: { $cond: [{ $and: [{ $eq: ["$state", "free"] }, { $lte: ["$expiresAt", soon] }] }, 1, 0] } },
        },
      },
    ]),
    Operation.aggregate([{ $match: { branchId: { $in: ids } } }, { $group: { _id: "$branchId", at: { $max: "$at" } } }]),
    Check.find({ branchId: { $in: ids }, checkedAt: { $ne: null } }).lean(),
  ]);
  const same = (a, b) => String(a) === String(b);
  return {
    bloodGroups: BLOOD_GROUPS,
    components: COMPONENTS,
    sources: SOURCES.filter((s) => s !== "transfer_in"),
    discardReasons: DISCARD_REASONS,
    usualShelfLifeDays: rules.USUAL_SHELF_LIFE_DAYS,
    expiringDays: EXPIRING_DAYS,
    maxUnits: MAX_UNITS,
    canUpdate: members.can(membership, "inventory.update") && org.status === "verified",
    branches: branches.map((b) => {
      const mine = rows.filter((r) => same(r._id.b, b._id));
      const check = checks.find((c) => same(c.branchId, b._id));
      // Every group and component is listed, so "none" is a real zero and not a gap.
      const stock = BLOOD_GROUPS.flatMap((g) =>
        COMPONENTS.map((c) => {
          const r = mine.find((x) => x._id.g === g && x._id.c === c) || {};
          return { bloodGroup: g, component: c, free: r.free || 0, held: r.held || 0, testing: r.testing || 0, expiringSoon: r.expiringSoon || 0 };
        }),
      );
      const total = (k) => stock.reduce((sum, r) => sum + r[k], 0);
      return {
        id: String(b._id), name: b.name, isMain: !!b.isMain, stock,
        canUpdate: members.can(membership, "inventory.update", { branchId: b._id }) && org.status === "verified",
        totals: { free: total("free"), held: total("held"), testing: total("testing"), expiringSoon: total("expiringSoon") },
        lastChangeAt: (changes.find((x) => same(x._id, b._id)) || {}).at || null,
        lastCheck: check ? { at: check.checkedAt, problems: check.problemCount } : null,
      };
    }),
  };
}

const RECENT_DAYS = 7;
const anywhere = (words) => new RegExp(words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");

/**
 * Batches of a branch. "current" ones still have usable bags, earliest expiry first, and after
 * them those that expired in the last days, whose bags have to be taken away. "expiring" ones
 * have usable bags that expire soon. "all" is every batch, newest first; so is a search (`q`)
 * by batch reference or bag number.
 */
async function batches(user, orgId, { branchId, bloodGroup, component, show = "current", q = "", page = 1, now = Date.now() } = {}) {
  if (!branchId) throw invalid({ branchId: "Choose a branch." });
  const { branch } = await access(user, orgId, "inventory.view", branchId);
  const match = { branchId: branch._id };
  if (BLOOD_GROUPS.includes(bloodGroup)) match.bloodGroup = bloodGroup;
  if (COMPONENTS.includes(component)) match.component = component;
  const p = Math.min(1000, Math.max(1, Math.floor(Number(page)) || 1));
  const skip = (p - 1) * PAGE;
  const words = typeof q === "string" ? q.trim().slice(0, 60) : "";
  let rows;
  if (words || show === "all") {
    const found = words ? [{ reference: anywhere(words) }, { _id: { $in: await Unit.distinct("batchId", { ...match, bagNumber: anywhere(words) }) } }] : null;
    rows = await Batch.find(found ? { ...match, $or: found } : match).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(PAGE + 1).lean();
  } else {
    const at = new Date(now);
    const usable = [{ state: { $in: ["testing", "free"] }, expiresAt: { $gt: at } }, { state: "held" }];
    const wanted =
      show === "expiring"
        ? { state: { $in: ["testing", "free", "held"] }, expiresAt: { $gt: at, $lte: new Date(now + EXPIRING_DAYS * DAY) } }
        : { $or: [...usable, { state: { $in: ["testing", "free", "expired"] }, expiresAt: { $gt: new Date(now - RECENT_DAYS * DAY), $lte: at } }] };
    const live = await Unit.aggregate([
      { $match: { ...match, ...wanted } },
      { $group: { _id: "$batchId", expiresAt: { $min: "$expiresAt" }, usable: { $max: { $or: [{ $eq: ["$state", "held"] }, { $gt: ["$expiresAt", at] }] } } } },
      { $sort: { usable: -1, expiresAt: 1, _id: 1 } },
      { $skip: skip },
      { $limit: PAGE + 1 },
    ]);
    const found = await Batch.find({ _id: { $in: live.map((x) => x._id) } }).lean();
    rows = live.map((x) => found.find((b) => String(b._id) === String(x._id))).filter(Boolean);
  }
  const items = rows.slice(0, PAGE);
  const counts = await countsOf(items.map((b) => b._id), now);
  return { items: items.map((b) => batchView(b, counts.get(String(b._id)))), page: p, hasMore: rows.length > PAGE };
}

async function batch(user, orgId, batchId, { now = Date.now() } = {}) {
  const { batch: b } = await batchFor(user, orgId, batchId, "inventory.view");
  const units = await Unit.find({ batchId: b._id }).sort({ number: 1 }).lean();
  return { batch: await viewOne(b, now), units: units.map((u) => unitView(u, now)) };
}

/** Everything that ever happened to one bag, including before it came from another branch. */
async function unitHistory(user, orgId, unitId, { now = Date.now() } = {}) {
  const { org } = await members.requireOrgPermission(user._id, orgId, "inventory.view");
  const unit = isId(unitId) ? await Unit.findOne({ _id: unitId, organizationId: org._id }).lean() : null;
  if (!unit) throw notFound("Bag");
  await access(user, orgId, "inventory.view", unit.branchId);
  const chain = [unit];
  while (chain[0].originUnitId && chain.length < 20) {
    const before = await Unit.findOne({ _id: chain[0].originUnitId, organizationId: org._id }).lean();
    if (!before) break;
    chain.unshift(before);
  }
  const rows = await Ledger.find({ unitId: { $in: chain.map((u) => u._id) } }).lean();
  const place = (r) => chain.findIndex((u) => String(u._id) === String(r.unitId));
  rows.sort((a, b) => place(a) - place(b) || a.seq - b.seq);
  return {
    unit: { ...unitView(unit, now), batchId: String(unit.batchId), branchId: String(unit.branchId), bloodGroup: unit.bloodGroup, component: unit.component },
    history: rows.map((r) => ({ from: r.from, to: r.to, branchId: String(r.branchId), reason: r.reason, note: r.note, by: r.actorName, byStaff: r.actorType === "user", at: r.at })),
  };
}

/** The branch's stock history, newest first. `before` is the id of the last line shown. */
async function history(user, orgId, { branchId, before = null, limit = 30 } = {}) {
  if (!branchId) throw invalid({ branchId: "Choose a branch." });
  const { branch } = await access(user, orgId, "inventory.view", branchId);
  const filter = { branchId: branch._id };
  if (before && isId(before)) {
    const last = await Operation.findOne({ _id: before, branchId: branch._id }).select("at").lean();
    if (last) filter.$or = [{ at: { $lt: last.at } }, { at: last.at, _id: { $lt: last._id } }];
  }
  const n = Math.min(100, Math.max(1, Math.floor(Number(limit)) || 30));
  const rows = await Operation.find(filter).sort({ at: -1, _id: -1 }).limit(n + 1).lean();
  return { items: rows.slice(0, n).map(operationView), hasMore: rows.length > n };
}

// ---- changing -----------------------------------------------------------------------------

/** Adds a batch. Every bag starts "in testing" and can't be held until it is cleared. */
async function receive(user, orgId, body = {}, { key, now = Date.now() } = {}) {
  if (!body.branchId) throw invalid({ branchId: "Choose a branch." });
  const { org, branch } = await access(user, orgId, "inventory.update", body.branchId);
  const { bagNumbers, units, ...data } = rules.validateBatch(body, now);
  const out = await once({ actorId: user._id, key, now, action: "receive", input: { branchId: branch._id, units, bagNumbers, ...data } }, async (session) => {
    const keys = bagNumbers.filter(Boolean).map((n) => `${data.component}:${n}`);
    const taken = keys.length ? await Unit.findOne({ organizationId: org._id, bagKey: { $in: keys } }).session(session).lean() : null;
    if (taken) throw new ApplicationError(409, "DUPLICATE_BAG", `Bag ${taken.bagNumber} is already in your records.`, { bagNumbers: `${taken.bagNumber} is already entered.` });
    const [doc] = await Batch.create([{ ...data, unitsReceived: units, organizationId: org._id, branchId: branch._id, createdBy: user._id }], { session });
    const a = open(session, { type: "received", organizationId: org._id, branchId: branch._id, actor: user, now, note: data.note });
    await a.enter(
      Array.from({ length: units }, (_, i) => ({
        _id: new mongoose.Types.ObjectId(), organizationId: org._id, branchId: branch._id, batchId: doc._id, number: i + 1,
        bagNumber: bagNumbers[i] || "", ...(bagNumbers[i] ? { bagKey: `${data.component}:${bagNumbers[i]}` } : {}),
        bloodGroup: data.bloodGroup, component: data.component, expiresAt: data.expiresAt,
      })),
      "testing",
    );
    await a.close({ units, bloodGroup: data.bloodGroup, component: data.component, batchId: doc._id });
    return { batch: await viewOne(doc.toObject(), now, session) };
  });
  return report(out, org, branch, user, "blood_received", { bloodGroup: data.bloodGroup, component: data.component, units });
}

/** After the action is saved: one line in the organization's activity, once. */
async function report({ result, replayed }, org, branch, user, type, data) {
  if (!replayed) await activity.record({ organizationId: org._id, branchId: branch._id, type, actor: user, data });
  return { ...result, replayed };
}

/** What the person chose: certain bags, or a number of bags of the batch. */
function selection(body) {
  if (body.unitIds !== undefined) {
    const list = Array.isArray(body.unitIds) ? [...new Set(body.unitIds.map(String))].sort() : [];
    if (!list.length || list.length > MAX_UNITS || !list.every(isId)) throw invalid({ unitIds: "Choose at least one bag." });
    return { unitIds: list };
  }
  const units = Number(body.units);
  if (!Number.isInteger(units) || units < 1 || units > MAX_UNITS) throw invalid({ units: "Enter a whole number of bags." });
  return { units };
}

/** Those bags, if every one is in one of `states` and hasn't expired. */
async function select(session, batchDoc, chosen, states, now) {
  if (chosen.unitIds) {
    const rows = await Unit.find({ _id: { $in: chosen.unitIds }, batchId: batchDoc._id }).sort({ number: 1 }).session(session).lean();
    if (rows.length !== chosen.unitIds.length) throw invalid({ unitIds: "Choose bags from this batch." });
    if (rows.some((u) => u.state === "held" && !states.includes("held"))) throw new ApplicationError(409, "BAG_HELD", "A chosen bag is held for a request. Change that reservation first.");
    if (rows.some((u) => !states.includes(u.state))) throw stockChanged();
    if (rows.some((u) => isExpired(u, now))) throw new ApplicationError(409, "BAG_EXPIRED", "A chosen bag has expired. It is already out of your usable stock.");
    return rows;
  }
  const rows = await Unit.find({ batchId: batchDoc._id, state: { $in: states }, expiresAt: { $gt: new Date(now) } }).session(session).lean();
  if (rows.length < chosen.units) {
    throw new ApplicationError(409, "NOT_ENOUGH_UNITS", `Only ${rows.length} bag(s) of this batch can be changed.`, { units: "More than what's there." });
  }
  const order = (u) => states.indexOf(u.state) * 1e6 + u.number;
  return rows.sort((a, b) => order(a) - order(b)).slice(0, chosen.units);
}

/** Shared shape of the simple changes: choose bags of a batch, move them, write it down. */
async function moveBags(user, orgId, batchId, body, { key, now, type, states, to, activityType, reason = "", freeNumber = false }) {
  const { org, branch, batch: b } = await batchFor(user, orgId, batchId, "inventory.update");
  const chosen = selection(body);
  const note = text(body.note, 300);
  const out = await once({ actorId: user._id, key, now, action: type, input: { batchId: b._id, ...chosen, reason, note } }, async (session) => {
    const units = await select(session, b, chosen, states, now);
    const a = open(session, { type, organizationId: org._id, branchId: branch._id, actor: user, now, reason, note });
    await a.move(units, to, { freeNumber });
    await a.close({ units: units.length, bloodGroup: b.bloodGroup, component: b.component, batchId: b._id });
    return { batch: await viewOne(b, now, session), changed: units.length };
  });
  return report(out, org, branch, user, activityType, { bloodGroup: b.bloodGroup, component: b.component, units: out.result.changed, ...(reason ? { reason } : {}) });
}

/** The bank finished its own tests: these bags may be held and given. */
const clear = (user, orgId, batchId, body = {}, { key, now = Date.now() } = {}) =>
  moveBags(user, orgId, batchId, body, { key, now, type: "cleared", states: ["testing"], to: "free", activityType: "blood_cleared" });

/** Takes cleared bags back for another look, for example when they were cleared by mistake. */
const backToTesting = (user, orgId, batchId, body = {}, { key, now = Date.now() } = {}) =>
  moveBags(user, orgId, batchId, body, { key, now, type: "back_to_testing", states: ["free"], to: "testing", activityType: "blood_back_to_testing" });

async function discard(user, orgId, batchId, body = {}, { key, now = Date.now() } = {}) {
  const reason = String(body.reason || "");
  if (DISCARD_REASONS.includes(reason) && !(reason === "other" && !text(body.note, 300))) {
    return moveBags(user, orgId, batchId, body, { key, now, type: "discarded", states: ["testing", "free"], to: "discarded", activityType: "blood_discarded", reason, freeNumber: reason === "entry_mistake" });
  }
  // Someone who may not do this learns that first, not what the form expects.
  await batchFor(user, orgId, batchId, "inventory.update");
  throw invalid(reason === "other" ? { note: "Write what happened." } : { reason: "Choose a reason." });
}

/**
 * Moves bags to another branch. The old records end as "transferred" and new ones that point
 * back to them start at the other branch, both in one step, so a bag is never in two places
 * or in none.
 */
async function transfer(user, orgId, batchId, body = {}, { key, now = Date.now() } = {}) {
  const { org, branch, batch: b } = await batchFor(user, orgId, batchId, "inventory.update");
  if (!isId(body.toBranchId) || String(body.toBranchId) === String(branch._id)) throw invalid({ toBranchId: "Choose another branch." });
  const { branch: to } = await access(user, orgId, "inventory.update", body.toBranchId);
  const chosen = selection(body);
  const note = text(body.note, 300);
  const out = await once({ actorId: user._id, key, now, action: "transfer", input: { batchId: b._id, toBranchId: to._id, ...chosen, note } }, async (session) => {
    const units = await select(session, b, chosen, ["free", "testing"], now);
    const leave = open(session, { type: "transfer_out", organizationId: org._id, branchId: branch._id, actor: user, now, note });
    await leave.move(units, "transferred", { freeNumber: true });
    await leave.close({ units: units.length, bloodGroup: b.bloodGroup, component: b.component, batchId: b._id, otherBranchId: to._id });

    const { _id, createdAt, updatedAt, __v, ...copy } = b;
    const [arrived] = await Batch.create(
      [{ ...copy, branchId: to._id, unitsReceived: units.length, source: "transfer_in", sourceName: branch.name, note, originBatchId: b._id, createdBy: user._id }],
      { session },
    );
    const arrive = open(session, { type: "transfer_in", organizationId: org._id, branchId: to._id, actor: user, now, note });
    const fresh = units.map((u, i) => ({
      _id: new mongoose.Types.ObjectId(), organizationId: org._id, branchId: to._id, batchId: arrived._id, number: i + 1,
      bagNumber: u.bagNumber, ...(u.bagKey ? { bagKey: u.bagKey } : {}), bloodGroup: u.bloodGroup, component: u.component, expiresAt: u.expiresAt, originUnitId: u._id,
      was: u.state,
    }));
    for (const state of ["testing", "free"]) {
      const part = fresh.filter((u) => u.was === state).map(({ was, ...u }) => u);
      if (part.length) await arrive.enter(part, state);
    }
    await arrive.close({ units: units.length, bloodGroup: b.bloodGroup, component: b.component, batchId: arrived._id, otherBranchId: branch._id });
    return { batch: await viewOne(b, now, session), arrived: await viewOne(arrived.toObject(), now, session), changed: units.length };
  });
  return report(out, org, branch, user, "blood_transferred", { bloodGroup: b.bloodGroup, component: b.component, units: out.result.changed, toBranch: to.name });
}

// ---- daily job ----------------------------------------------------------------------------

/**
 * Closes the records of bags past their expiry. This only tidies up: expired bags are
 * already left out wherever stock is read or held. Held bags are left to their hold.
 */
async function expireDue({ now = Date.now(), size = MAX_UNITS } = {}) {
  const due = { state: { $in: ["testing", "free"] }, expiresAt: { $lte: new Date(now) } };
  let expired = 0;
  for (const branchId of await Unit.distinct("branchId", due)) {
    for (;;) {
      const n = await run(async (session) => {
        const units = await Unit.find({ ...due, branchId }).sort({ _id: 1 }).limit(size).session(session).lean();
        if (!units.length) return 0;
        const a = open(session, { type: "expired", organizationId: units[0].organizationId, branchId, now });
        await a.move(units, "expired");
        await a.close({ units: units.length });
        return units.length;
      });
      expired += n;
      if (n < size) break;
    }
  }
  return expired;
}

module.exports = { overview, batches, batch, unitHistory, history, receive, clear, backToTesting, discard, transfer, expireDue };
