// One stock action inside a transaction. It is the only code that changes a bag, and it
// always writes the bag's history entry with it, so the two can't disagree.
//
//   const a = open(session, { type, organizationId, branchId, actor, now });
//   await a.enter(units) / await a.move(units, "held", { holdId });
//   await a.close({ units: 2, bloodGroup, component });
const mongoose = require("mongoose");
const Unit = require("../../models/bloodUnitModel");
const Ledger = require("../../models/bloodLedgerModel");
const Operation = require("../../models/bloodStockOperationModel");
const { MOVES, isExpired } = require("./rules");
const { touch } = require("./levels");
const { ApplicationError } = require("../organizations/applications");

const SYSTEM = null; // actor for jobs
const who = (actor) =>
  actor ? { actorType: "user", actorId: actor._id, actorName: String(actor.name || "").slice(0, 120) } : { actorType: "system", actorId: null, actorName: "" };

const stockChanged = () => new ApplicationError(409, "STOCK_CHANGED", "The stock changed while you were working. Check the new count and try again.");

function open(session, { type, organizationId, branchId, actor = SYSTEM, now = Date.now(), reason = "", note = "" }) {
  if (!session || !session.inTransaction()) throw new Error("Blood stock changes need a transaction.");
  const id = new mongoose.Types.ObjectId();
  const at = new Date(now);
  let changes = 0;

  const entries = (units, to, holdId, why) =>
    units.map((u) => ({
      unitId: u._id, seq: u.seq, operationId: id, organizationId: u.organizationId, branchId: u.branchId, batchId: u.batchId,
      from: u.from, to, holdId: holdId || null, reason: why, note, ...who(actor), at,
    }));

  return {
    id,
    at,

    /** Records new bags. Each starts its history at 0. */
    async enter(units, state) {
      const docs = units.map((u) => ({ ...u, state, stateAt: at, holdId: null, seq: 0 }));
      await Unit.insertMany(docs, { session });
      await Ledger.insertMany(entries(docs.map((u) => ({ ...u, from: null })), state, null, reason), { session });
      changes += docs.length;
      return docs;
    },

    /**
     * Moves bags to another state, all or none. `units` were read in this transaction; if
     * anyone changed one since, the update matches fewer and the whole action is undone.
     */
    async move(units, to, { holdId = null, reason: why = reason, freeNumber = false } = {}) {
      if (!units.length) return;
      for (const u of units) {
        if (!MOVES[u.state].includes(to)) throw new Error(`A ${u.state} bag can't become ${to}.`);
      }
      if ((to === "held") !== !!holdId) throw new Error("A bag has a hold exactly while it is held.");
      const owner = holdId || (units[0].state === "held" ? units[0].holdId : null); // the hold this change is about
      const r = await Unit.updateMany(
        { _id: { $in: units.map((u) => u._id) }, state: { $in: [...new Set(units.map((u) => u.state))] } },
        { $set: { state: to, stateAt: at, holdId, reason: why }, $inc: { seq: 1 }, ...(freeNumber ? { $unset: { bagKey: 1 } } : {}) },
        { session },
      );
      if (r.modifiedCount !== units.length) throw stockChanged();
      await Ledger.insertMany(entries(units.map((u) => ({ ...u, seq: u.seq + 1, from: u.state })), to, owner, why), { session });
      changes += units.length;
    },

    /** Puts bags back where they were free, except those that expired meanwhile. */
    async putBack(units, to = "free", options = {}) {
      const gone = units.filter((u) => isExpired(u, now));
      await this.move(units.filter((u) => !isExpired(u, now)), to, options);
      await this.move(gone, "expired", options);
      return { returned: units.length - gone.length, expired: gone.length };
    },

    /** Writes the line for the branch's stock history. */
    async close(line) {
      await Operation.create([{ _id: id, organizationId, branchId, type, reason, note, ...who(actor), at, ...line, changes }], { session });
      touch(session, branchId);
      return id;
    },
  };
}

module.exports = { open, stockChanged, SYSTEM };
