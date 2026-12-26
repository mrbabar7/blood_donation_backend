// Everything the Blood Bank saves goes through here: one action, one transaction. If any
// part fails, nothing is saved. When two people change the same bag at once the database
// lets one through; the other's work is run again from the start and sees the new stock.
//
// Because the work can run more than once, it must only use its session for reads and writes
// and must not notify anyone. Notifications go out after `run` or `once` returns.
const crypto = require("crypto");
const mongoose = require("mongoose");
const Key = require("../../models/bloodActionKeyModel");
const { ready } = require("./setup");
const { publishTouched } = require("./levels");
const { ApplicationError } = require("../organizations/applications");

const OPTIONS = { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" };
// How long to keep trying against other people's changes before asking to try again.
const PATIENCE_MS = 20 * 1000;
const KEY_RE = /^[A-Za-z0-9_\-:.]{8,128}$/;

const busy = () => new ApplicationError(503, "BUSY", "The stock is being changed by others right now. Please try again.");

async function run(work, { patienceMs = PATIENCE_MS } = {}) {
  await ready();
  const giveUpAt = Date.now() + patienceMs;
  const session = await mongoose.startSession();
  try {
    const result = await session.withTransaction(async () => {
      if (Date.now() > giveUpAt) throw busy();
      return work(session);
    }, OPTIONS);
    await publishTouched(session);
    return result;
  } catch (err) {
    // Saved or not, the same key can safely be sent again.
    if (err && typeof err.hasErrorLabel === "function" && (err.hasErrorLabel("TransientTransactionError") || err.hasErrorLabel("UnknownTransactionCommitResult"))) throw busy();
    throw err;
  } finally {
    await session.endSession();
  }
}

/** The same text for the same details, whatever order the fields came in. */
function stable(value) {
  if (value instanceof Date) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((x) => stable(x === undefined ? null : x)).join(",")}]`;
  if (value && typeof value === "object") {
    if (typeof value.toHexString === "function") return JSON.stringify(value.toHexString());
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

// Two first taps, two first requests of one person, or the same random request number: doing
// it again gives the right answer.
const RETRY = ["blood_action_keys", "blood_requesters", "number_1 dup key"];
const isClash = (err) => err && err.code === 11000 && RETRY.some((x) => String(err.message || "").includes(x));

/**
 * Runs an action once per key. `work(session)` returns a plain result, which is stored with
 * the key. Resolves to { result, replayed }: replayed means it had already been done.
 */
async function once({ actorId, key, action, input, now = Date.now() }, work) {
  const k = String(key || "").trim();
  if (!KEY_RE.test(k)) throw new ApplicationError(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header is required.");
  const fingerprint = crypto.createHash("sha256").update(stable({ action, input })).digest("hex");
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run(async (session) => {
        const prior = await Key.findOne({ actorId, key: k }).session(session).lean();
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new ApplicationError(422, "IDEMPOTENCY_KEY_REUSED", "This key was used for another action.");
          return { result: prior.result, replayed: true };
        }
        // Taken first, so a second tap waits here instead of doing the work and failing.
        const [row] = await Key.create([{ actorId, key: k, fingerprint, createdAt: new Date(now) }], { session });
        const result = JSON.parse(JSON.stringify(await work(session)));
        await Key.updateOne({ _id: row._id }, { $set: { result } }, { session });
        return { result, replayed: false };
      });
    } catch (err) {
      if (isClash(err) && attempt < 5) continue;
      throw err;
    }
  }
}

module.exports = { run, once, stable };
