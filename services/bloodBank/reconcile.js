// The daily check: replays the history of every bag and compares it with the bags, holds,
// requests and batches. It only reads. A difference is reported to the bank's owner and managers and is
// never corrected by the server, because only the bank can count its fridge.
const Batch = require("../../models/bloodBatchModel");
const Unit = require("../../models/bloodUnitModel");
const Hold = require("../../models/bloodHoldModel");
const Ledger = require("../../models/bloodLedgerModel");
const Operation = require("../../models/bloodStockOperationModel");
const Check = require("../../models/bloodStockCheckModel");
const Request = require("../../models/bloodBankRequestModel");
const Branch = require("../../models/organizationBranchModel");
const Membership = require("../../models/organizationMembershipModel");
const members = require("../organizations/members");
const { pktToday } = require("../organizations/validation");
const { run } = require("./transaction");
const { MOVES } = require("./rules");

const CHUNK = 500;
const KEEP = 50; // problems stored per branch
const STUCK_MS = 60 * 60 * 1000;

let notifier = null;
/** Tests capture notifications here instead of sending them. */
function setNotifier(fn) {
  notifier = fn;
}
const notify = (n) => (notifier || require("../../controllers/notificationController").createNotification)(n);

const groupBy = (rows, key) => {
  const m = new Map();
  for (const r of rows) {
    const k = String(r[key]);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return m;
};

/** What is wrong with one bag's history, or "". */
function historyProblem(unit, entries) {
  const list = [...entries].sort((a, b) => a.seq - b.seq);
  if (list.length !== unit.seq + 1 || list.some((e, i) => e.seq !== i)) return "history_incomplete";
  if (list[0].from !== null || list.some((e, i) => i > 0 && (e.from !== list[i - 1].to || !(MOVES[e.from] || []).includes(e.to)))) return "history_broken";
  const last = list[list.length - 1];
  if (last.to !== unit.state) return "state_differs";
  if (unit.state === "held" && String(last.holdId) !== String(unit.holdId)) return "hold_differs";
  return "";
}

/**
 * Checks one branch and returns { units, problems }. Works through the records in steps.
 * Every step reads one consistent moment, so work going on meanwhile isn't mistaken for a
 * problem.
 */
async function checkBranch(branchId, { now = Date.now(), chunk = CHUNK } = {}) {
  const problems = [];
  let units = 0;

  /** Reads `Model` in steps by id, each in its own snapshot, and collects what `look` finds. */
  const walk = async (Model, filter, look) => {
    let last = null;
    for (;;) {
      const { rows, found } = await run(async (session) => {
        const page = await Model.find({ branchId, ...filter, ...(last ? { _id: { $gt: last } } : {}) }).sort({ _id: 1 }).limit(chunk).session(session).lean();
        return { rows: page, found: page.length ? await look(page, session) : [] };
      });
      problems.push(...found);
      if (Model === Unit) units += rows.length;
      if (rows.length < chunk) return;
      last = rows[rows.length - 1]._id;
    }
  };

  await walk(Unit, {}, async (page, session) => {
    const entries = groupBy(await Ledger.find({ unitId: { $in: page.map((u) => u._id) } }).session(session).lean(), "unitId");
    const batches = groupBy(await Batch.find({ _id: { $in: page.map((u) => u.batchId) } }).session(session).lean(), "_id");
    const holds = groupBy(await Hold.find({ _id: { $in: page.map((u) => u.holdId).filter(Boolean) } }).session(session).lean(), "_id");
    return page.flatMap((u) => {
      const found = [historyProblem(u, entries.get(String(u._id)) || [])];
      const [b] = batches.get(String(u.batchId)) || [];
      if (!b) found.push("batch_missing");
      else if (["bloodGroup", "component"].some((f) => b[f] !== u[f]) || String(b.branchId) !== String(u.branchId) || +b.expiresAt !== +u.expiresAt) found.push("bag_differs_from_batch");
      if (u.state === "held") {
        const [h] = holds.get(String(u.holdId)) || [];
        if (!h || h.state !== "active") found.push("held_without_hold");
        else if (["bloodGroup", "component"].some((f) => h[f] !== u[f]) || String(h.branchId) !== String(u.branchId)) found.push("held_for_other_blood");
      }
      return found.filter(Boolean).map((kind) => ({ kind, unitId: String(u._id), batchId: String(u.batchId) }));
    });
  });

  await walk(Batch, {}, async (page, session) => {
    const counts = await Unit.aggregate([{ $match: { batchId: { $in: page.map((b) => b._id) } } }, { $group: { _id: "$batchId", n: { $sum: 1 } } }]).session(session);
    const n = new Map(counts.map((c) => [String(c._id), c.n]));
    return page.filter((b) => (n.get(String(b._id)) || 0) !== b.unitsReceived).map((b) => ({ kind: "bags_missing_from_batch", batchId: String(b._id), expected: b.unitsReceived, found: n.get(String(b._id)) || 0 }));
  });

  await walk(Hold, { state: "active" }, async (page, session) => {
    const counts = await Unit.aggregate([{ $match: { holdId: { $in: page.map((h) => h._id) }, state: "held" } }, { $group: { _id: "$holdId", n: { $sum: 1 } } }]).session(session);
    const n = new Map(counts.map((c) => [String(c._id), c.n]));
    const requests = groupBy(await Request.find({ _id: { $in: page.map((h) => h.requestId) } }).session(session).lean(), "_id");
    return page.flatMap((h) => {
      const found = [];
      const [r] = requests.get(String(h.requestId)) || [];
      if (!r || !Request.RESERVED.includes(r.status) || String(r.holdId) !== String(h._id)) found.push({ kind: "hold_without_request", holdId: String(h._id) });
      if ((n.get(String(h._id)) || 0) !== h.units) found.push({ kind: "hold_count_differs", holdId: String(h._id), expected: h.units, found: n.get(String(h._id)) || 0 });
      // Overdue holds are closed within minutes. One that stays open blocks blood.
      if (+h.closesAt < now - STUCK_MS) found.push({ kind: "hold_overdue", holdId: String(h._id) });
      return found;
    });
  });

  await walk(Request, { status: { $in: Request.RESERVED } }, async (page, session) => {
    const active = groupBy(await Hold.find({ requestId: { $in: page.map((r) => r._id) }, state: "active" }).session(session).lean(), "requestId");
    return page.filter((r) => {
      const [h] = active.get(String(r._id)) || [];
      return !h || h.units !== r.heldUnits || +h.closesAt !== +r.dueAt;
    }).map((r) => ({ kind: "request_differs_from_hold", requestId: String(r._id) }));
  });

  await walk(Operation, {}, async (page, session) => {
    const counts = await Ledger.aggregate([{ $match: { operationId: { $in: page.map((o) => o._id) } } }, { $group: { _id: "$operationId", n: { $sum: 1 } } }]).session(session);
    const n = new Map(counts.map((c) => [String(c._id), c.n]));
    return page.filter((o) => (n.get(String(o._id)) || 0) !== o.changes).map((o) => ({ kind: "action_incomplete", operationId: String(o._id), expected: o.changes, found: n.get(String(o._id)) || 0 }));
  });

  return { units, problems };
}

/** The owner, and managers of the branch. */
async function tellManagers(branch, count) {
  const list = await Membership.find({ organizationId: branch.organizationId, status: "active", role: { $in: ["owner", "manager"] } }).lean();
  for (const m of list.filter((x) => members.coversBranch(x, branch._id))) {
    try {
      await notify({
        userId: m.userId,
        title: "Check your blood stock records",
        message: `The daily check found ${count} difference(s) in the stock records of ${branch.name}. Nothing was changed. Please compare them with your fridge.`,
        link: "/organization",
        data: { organizationId: String(branch.organizationId), branchId: String(branch._id) },
        critical: true,
      });
    } catch (_) { /* the result is saved either way */ }
  }
}

/** Takes today's run for a branch. False when another server already has it. */
async function claim(branchId, organizationId, day) {
  try {
    const r = await Check.updateOne({ branchId, day: { $ne: day } }, { $set: { day, organizationId } }, { upsert: true });
    return r.modifiedCount + r.upsertedCount > 0;
  } catch (err) {
    if (err && err.code === 11000) return false;
    throw err;
  }
}

/** Checks every branch that has stock, once a day. */
async function runDaily({ now = Date.now() } = {}) {
  const day = pktToday(now);
  const totals = { branches: 0, problems: 0, failed: 0 };
  for (const branchId of await Batch.distinct("branchId")) {
    const branch = await Branch.findById(branchId).lean();
    if (!branch || !(await claim(branchId, branch.organizationId, day))) continue;
    try {
      const { units, problems } = await checkBranch(branchId, { now });
      await Check.updateOne({ branchId }, { $set: { checkedAt: new Date(now), units, problemCount: problems.length, problems: problems.slice(0, KEEP) } });
      totals.branches += 1;
      totals.problems += problems.length;
      if (problems.length) {
        console.error(`[blood-bank] ${problems.length} stock record difference(s) at branch ${branchId}: ${[...new Set(problems.map((p) => p.kind))].join(", ")}`);
        await tellManagers(branch, problems.length);
      }
    } catch (err) {
      // One branch that can't be checked must not stop the others. It is tried again on the next run.
      totals.failed += 1;
      await Check.updateOne({ branchId, day }, { $set: { day: "" } }).catch(() => {});
      console.error(`[blood-bank] stock check failed for branch ${branchId}:`, err.message);
    }
  }
  return totals;
}

module.exports = { checkBranch, runDaily, setNotifier };
