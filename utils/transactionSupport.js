// Can this database save several changes as one step (a transaction)? Blood bank stock needs
// it: a bag, its hold and the request must change together or not at all. MongoDB supports
// it on a replica set (including a single-server one) or a sharded cluster, not on a
// standalone server.
//
// The check runs a real transaction that only reads and matches nothing, so it is safe on
// any database: it writes nothing and returns no data.
const mongoose = require("mongoose");

async function checkTransactions(connection = mongoose.connection) {
  const result = { supported: false, topology: "unknown", version: "", reason: "" };
  if (connection.readyState !== 1) return { ...result, reason: "not_connected" };

  try {
    const hello = await connection.db.admin().command({ hello: 1 });
    result.topology = hello.msg === "isdbgrid" ? "sharded" : hello.setName ? "replica_set" : "standalone";
  } catch {
    // The transaction below still gives the answer.
  }
  try {
    result.version = (await connection.db.admin().command({ buildInfo: 1 })).version || "";
  } catch {
    // Some hosted databases don't share it.
  }

  const session = await connection.startSession();
  try {
    session.startTransaction({ readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" });
    await connection.db
      .collection("users")
      .find({ _id: new mongoose.Types.ObjectId() }, { session, projection: { _id: 1 }, maxTimeMS: 5000 })
      .toArray();
    await session.commitTransaction();
    result.supported = true;
  } catch (err) {
    if (session.inTransaction()) await session.abortTransaction().catch(() => {});
    // 20 IllegalOperation / 263 OperationNotSupportedInTransaction: the server can't do it at all.
    result.reason = result.topology === "standalone" || err.code === 20 || err.code === 263 ? "not_a_replica_set" : "check_failed";
  } finally {
    await session.endSession();
  }
  return result;
}

/** One line for the server log. Never includes the database address. */
function describe(r) {
  const where = `${r.topology.replace("_", " ")}${r.version ? `, MongoDB ${r.version}` : ""}`;
  if (r.supported) return `Database transactions: SUPPORTED (${where})`;
  const why = { not_a_replica_set: "the server is not a replica set", not_connected: "no connection" }[r.reason] || "the check failed, try again";
  return `Database transactions: NOT AVAILABLE (${where}): ${why}`;
}

module.exports = { checkTransactions, describe };
