// The transaction check against two real MongoDB servers: a standalone one and a replica set.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { checkTransactions, describe } = require("../utils/transactionSupport");

async function withServer(t, start, fn) {
  let server;
  try {
    server = await start(require("mongodb-memory-server-core"));
  } catch (err) {
    return t.skip(`real MongoDB unavailable: ${err.message}`.slice(0, 200));
  }
  const connection = await mongoose.createConnection(server.getUri(), { dbName: "check" }).asPromise();
  try {
    await fn(connection);
  } finally {
    await connection.close();
    await server.stop();
  }
}

test("a standalone server is reported as not able to run transactions", (t) =>
  withServer(t, (m) => m.MongoMemoryServer.create(), async (c) => {
    const r = await checkTransactions(c);
    assert.deepEqual([r.supported, r.topology, r.reason], [false, "standalone", "not_a_replica_set"]);
    assert.match(describe(r), /NOT AVAILABLE \(standalone, MongoDB \d/);
  }));

test("a single-server replica set supports them, and the check writes nothing", (t) =>
  withServer(t, (m) => m.MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } }), async (c) => {
    const r = await checkTransactions(c);
    assert.deepEqual([r.supported, r.topology, r.reason], [true, "replica_set", ""]);
    assert.match(describe(r), /SUPPORTED \(replica set/);
    assert.deepEqual(await c.db.listCollections().toArray(), []);
  }));

test("no connection is reported, not thrown", async () => {
  const r = await checkTransactions({ readyState: 0 });
  assert.equal(r.reason, "not_connected");
  assert.match(describe(r), /no connection/);
});
