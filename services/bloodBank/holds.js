// Setting bags aside for a blood request, and what can happen to them after that.
//
// Every function takes the session of the caller's transaction, so the request's status and
// its bags change together or not at all. They check the stock, not the person: whoever
// calls them has already checked that this person may act on this request.
//
// Each one starts by locking the request's active hold. Two people acting on the same hold
// at the same moment therefore can't both succeed: the second finds it ended.
const mongoose = require("mongoose");
const Unit = require("../../models/bloodUnitModel");
const Hold = require("../../models/bloodHoldModel");
const { open, stockChanged } = require("./action");
const { MAX_UNITS, DISCARD_REASONS, invalid, isExpired } = require("./rules");
const { ApplicationError } = require("../organizations/applications");

const ids = (list) => [...new Set((list || []).map(String))];
const notEnough = (free) =>
  new ApplicationError(409, "NOT_ENOUGH_UNITS", free ? `Only ${free} bag(s) can be held until then.` : "No bag can be held until then.", { available: free });

const view = (h) => ({
  id: String(h._id), requestId: String(h.requestId), branchId: String(h.branchId), bloodGroup: h.bloodGroup, component: h.component,
  state: h.state, units: h.units, issuedUnits: h.issuedUnits || 0, until: h.until, closesAt: h.closesAt, endReason: h.endReason || "",
});

/** Bags of the exact group and component that stay usable after `after`, earliest expiry first. */
const holdable = ({ organizationId, branchId, bloodGroup, component }, after) => ({
  organizationId, branchId, bloodGroup, component, state: "free", expiresAt: { $gt: new Date(after) },
});

/** The free bags to take: those chosen by staff, or the ones that expire first. */
async function choose(session, want, { unitIds = [], units = 0, after, now, except = [] }) {
  if (unitIds.length) {
    const wanted = ids(unitIds);
    if (wanted.length > MAX_UNITS || !wanted.every((x) => mongoose.isValidObjectId(x))) throw invalid({ unitIds: "Choose bags from the list." });
    const rows = await Unit.find({ _id: { $in: wanted }, organizationId: want.organizationId, branchId: want.branchId }).session(session).lean();
    if (rows.length !== wanted.length) throw invalid({ unitIds: "Choose bags from this branch." });
    if (rows.some((u) => u.bloodGroup !== want.bloodGroup || u.component !== want.component)) {
      throw new ApplicationError(409, "WRONG_BLOOD", `Only ${want.bloodGroup} bags of the same component can be held for this request.`);
    }
    if (rows.some((u) => u.state !== "free")) throw stockChanged();
    if (rows.some((u) => new Date(u.expiresAt).getTime() <= new Date(after).getTime())) {
      throw new ApplicationError(409, "EXPIRES_TOO_SOON", "A chosen bag expires before the hold ends. Choose another bag or a shorter time.");
    }
    return rows;
  }
  if (!Number.isInteger(units) || units < 1 || units > MAX_UNITS) throw invalid({ units: "Enter a whole number of bags." });
  const filter = { ...holdable(want, Math.max(new Date(after).getTime(), now)), _id: { $nin: except } };
  const rows = await Unit.find(filter).sort({ expiresAt: 1, _id: 1 }).limit(units).session(session).lean();
  if (rows.length < units) throw notEnough(rows.length);
  return rows;
}

function checkTimes(until, closesAt, now) {
  const u = new Date(until).getTime();
  const c = new Date(closesAt === undefined || closesAt === null ? until : closesAt).getTime();
  if (!Number.isFinite(u) || !Number.isFinite(c) || u <= now || c < u) throw invalid({ until: "Choose a time in the future." });
  return { until: new Date(u), closesAt: new Date(c) };
}

/** Locks the request's active hold for this transaction, with its bags. */
async function lock(session, { requestId, organizationId }, now, { allowOverdue = false } = {}) {
  const hold = await Hold.findOneAndUpdate({ requestId, organizationId, state: "active" }, { $inc: { revision: 1 } }, { new: true, session }).lean();
  if (!hold) throw new ApplicationError(409, "HOLD_ENDED", "These bags are no longer held for this request.");
  if (!allowOverdue && new Date(hold.closesAt).getTime() <= now) throw new ApplicationError(409, "HOLD_ENDED", "The time to collect these bags has ended.");
  const bags = await Unit.find({ holdId: hold._id, state: "held" }).sort({ expiresAt: 1, _id: 1 }).session(session).lean();
  if (bags.length !== hold.units) throw new Error(`Hold ${hold._id} says ${hold.units} bags but has ${bags.length}.`);
  return { hold, bags };
}

/** The bags with these ids, which must all be in the hold. */
function pickFrom(bags, unitIds, field) {
  const wanted = ids(unitIds);
  const picked = bags.filter((u) => wanted.includes(String(u._id)));
  if (picked.length !== wanted.length) throw new ApplicationError(409, "NOT_IN_HOLD", "A chosen bag isn't held for this request.", { [field]: "Reload the list." });
  return picked;
}

const line = (hold, units) => ({ units, bloodGroup: hold.bloodGroup, component: hold.component, holdId: hold._id });

/**
 * Sets bags aside: the ones staff chose (`unitIds`) or `units` bags, earliest expiry first.
 * All of them or none. `closesAt` is the deadline plus any extra time.
 */
async function hold(session, { requestId, organizationId, branchId, bloodGroup, component, units = 0, unitIds = [], until, closesAt, actor, now = Date.now() }) {
  const times = checkTimes(until, closesAt, now);
  if (await Hold.exists({ requestId, state: "active" }).session(session)) {
    throw new ApplicationError(409, "ALREADY_HELD", "Bags are already held for this request.");
  }
  const want = { organizationId, branchId, bloodGroup, component };
  const bags = await choose(session, want, { unitIds, units, after: times.closesAt, now });
  const [doc] = await Hold.create([{ requestId, ...want, ...times, units: bags.length, createdBy: actor ? actor._id : null }], { session });
  const a = open(session, { type: "held", organizationId, branchId, actor, now });
  await a.move(bags, "held", { holdId: doc._id });
  await a.close(line(doc, bags.length));
  return { ...view(doc.toObject()), unitIds: bags.map((u) => String(u._id)) };
}

/**
 * Changes the bags of a hold in one step: take some out, put others in, or both (a swap).
 * Bags taken out go back to free stock, back to testing, or are discarded with a reason.
 */
async function change(session, { requestId, organizationId, removeUnitIds = [], removeTo = "free", addUnitIds = [], addUnits = 0, reason = "", note = "", actor, now = Date.now() }) {
  if (!["free", "testing", "discarded"].includes(removeTo)) throw invalid({ removeTo: "Choose what happens to the bag." });
  if (removeTo === "discarded" && !DISCARD_REASONS.includes(reason)) throw invalid({ reason: "Choose a reason." });
  const { hold: h, bags } = await lock(session, { requestId, organizationId }, now);
  const out = pickFrom(bags, removeUnitIds, "removeUnitIds");
  if (!out.length && !addUnitIds.length && !addUnits) throw invalid({ removeUnitIds: "Choose what to change." });
  const incoming = addUnitIds.length || addUnits ? await choose(session, h, { unitIds: addUnitIds, units: addUnits, after: h.closesAt, now, except: out.map((u) => u._id) }) : [];
  const count = bags.length - out.length + incoming.length;
  if (count < 1) throw new ApplicationError(409, "HOLD_EMPTY", "This would leave no bag. Tell the person that you can't provide it instead.");
  if (count > MAX_UNITS) throw invalid({ addUnits: "That is too many bags for one request." });
  const a = open(session, { type: "hold_changed", organizationId, branchId: h.branchId, actor, now, reason, note });
  if (removeTo === "discarded") await a.move(out, "discarded", { freeNumber: reason === "entry_mistake" });
  else await a.putBack(out, removeTo);
  await a.move(incoming, "held", { holdId: h._id });
  await a.close(line(h, count));
  const next = await Hold.findOneAndUpdate({ _id: h._id }, { $set: { units: count } }, { new: true, session }).lean();
  return { ...view(next), removed: out.length, added: incoming.length };
}

/** Gives more (or less) time. Refused when a held bag would expire before the new end. */
async function extend(session, { requestId, organizationId, until, closesAt, actor, now = Date.now() }) {
  const times = checkTimes(until, closesAt, now);
  const { hold: h, bags } = await lock(session, { requestId, organizationId }, now);
  if (bags.some((u) => new Date(u.expiresAt).getTime() <= times.closesAt.getTime())) {
    throw new ApplicationError(409, "EXPIRES_TOO_SOON", "A held bag expires before that time. Swap the bag or choose a shorter time.");
  }
  const next = await Hold.findOneAndUpdate({ _id: h._id }, { $set: times }, { new: true, session }).lean();
  await open(session, { type: "hold_extended", organizationId, branchId: h.branchId, actor, now }).close(line(h, h.units));
  return view(next);
}

async function end(session, h, set, now) {
  return Hold.findOneAndUpdate({ _id: h._id, state: "active" }, { $set: { ...set, endedAt: new Date(now) } }, { new: true, session }).lean();
}

/** Lets every bag go, once: the request was cancelled, declined after a hold, or not collected. */
async function release(session, { requestId, organizationId, reason = "", note = "", actor, now = Date.now() }) {
  const { hold: h, bags } = await lock(session, { requestId, organizationId }, now, { allowOverdue: true });
  const a = open(session, { type: "hold_released", organizationId, branchId: h.branchId, actor, now, reason, note });
  const back = await a.putBack(bags);
  await a.close(line(h, bags.length));
  return { ...view(await end(session, h, { state: "released", endReason: reason }, now)), ...back };
}

/**
 * Hands bags over: all of the hold, or only `unitIds`. Bags that weren't given go back to
 * stock in the same step and need a reason.
 */
async function issue(session, { requestId, organizationId, unitIds = null, notGivenReason = "", note = "", actor, now = Date.now() }) {
  const { hold: h, bags } = await lock(session, { requestId, organizationId }, now);
  const given = unitIds === null ? bags : pickFrom(bags, unitIds, "unitIds");
  if (!given.length) throw invalid({ unitIds: "Choose the bags you are handing over." });
  if (given.some((u) => isExpired(u, now))) throw new ApplicationError(409, "BAG_EXPIRED", "A chosen bag has expired and can't be handed over.");
  const kept = bags.filter((u) => !given.includes(u));
  if (kept.length && !String(notGivenReason).trim()) throw invalid({ notGivenReason: "Say why the other bags weren't given." });
  const a = open(session, { type: "issued", organizationId, branchId: h.branchId, actor, now, note });
  await a.move(given, "issued");
  const back = await a.putBack(kept, "free", { reason: String(notGivenReason).trim().slice(0, 100) });
  await a.close(line(h, given.length));
  return { ...view(await end(session, h, { state: "issued", issuedUnits: given.length }, now)), ...back };
}

/** How many bags could be held now for a hold that ends at `until`. */
async function available(want, { until = Date.now(), session = null } = {}) {
  return Unit.countDocuments(holdable(want, Math.max(new Date(until).getTime(), Date.now()))).session(session);
}

module.exports = { hold, change, extend, release, issue, available };
