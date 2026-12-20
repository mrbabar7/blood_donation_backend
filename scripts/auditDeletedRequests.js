// Usage:  node scripts/auditDeletedRequests.js [--json]
//
// READ-ONLY audit for the Phase 0 review (decision 2, "keep history"). It writes
// nothing. It reports:
//   1. Requests that still carry a legacy TTL date (`expireAt`) and would be purged
//      by the TTL index until the server's startup backfill clears it.
//   2. Request ids that other collections still reference but that no longer
//      exist in `donationrequests` (deleted earlier by the TTL index or by the old
//      delete endpoints). For each, the partial facts those references hold.
//
// What it cannot do: bring a deleted request back. The references only hold
// fragments (who was notified, when, which donor). A full restore needs a
// database backup (for example a MongoDB Atlas snapshot or point-in-time
// restore), which this script does not touch.
require("dotenv").config();
const mongoose = require("mongoose");

const asId = (v) => {
  const s = v == null ? "" : String(v);
  return mongoose.Types.ObjectId.isValid(s) ? s : null;
};

(async () => {
  const asJson = process.argv.includes("--json");
  try {
    await mongoose.connect(process.env.MONGO_URI);
    const db = mongoose.connection.db;
    const requests = db.collection("donationrequests");

    const ttlByStatus = await requests
      .aggregate([{ $match: { expireAt: { $ne: null } } }, { $group: { _id: "$status", count: { $sum: 1 }, soonest: { $min: "$expireAt" } } }])
      .toArray();

    // Every request id referenced elsewhere, with where it was seen.
    const refs = new Map();
    const add = (id, where, fact) => {
      const k = asId(id);
      if (!k) return;
      if (!refs.has(k)) refs.set(k, { requestId: k, seenIn: new Set(), facts: [] });
      const r = refs.get(k);
      r.seenIn.add(where);
      if (fact && r.facts.length < 20) r.facts.push({ where, ...fact });
    };
    const scan = async (name, filter, project, toFact) => {
      const cursor = db.collection(name).find(filter, { projection: project });
      for await (const doc of cursor) toFact(doc);
    };
    await scan("notifications", { "data.requestId": { $exists: true } }, { userId: 1, type: 1, title: 1, createdAt: 1, "data.requestId": 1 }, (n) =>
      add(n.data && n.data.requestId, "notifications", { userId: String(n.userId), type: n.type || n.title || "", at: n.createdAt }),
    );
    await scan("messages", { requestId: { $exists: true } }, { requestId: 1, senderId: 1, createdAt: 1 }, (m) =>
      add(m.requestId, "messages", { senderId: String(m.senderId || ""), at: m.createdAt }),
    );
    await scan("calls", {}, { requestId: 1, callerId: 1, calleeId: 1, startedAt: 1 }, (c) =>
      add(c.requestId, "calls", { callerId: String(c.callerId || ""), calleeId: String(c.calleeId || ""), at: c.startedAt }),
    );
    await scan("donationlogs", {}, { requestId: 1, donorId: 1, date: 1 }, (l) =>
      add(l.requestId, "donationlogs", { donorId: String(l.donorId || ""), at: l.date }),
    );

    const ids = [...refs.keys()];
    const existing = new Set();
    for (let i = 0; i < ids.length; i += 1000) {
      const chunk = ids.slice(i, i + 1000).map((s) => new mongoose.Types.ObjectId(s));
      const found = await requests.find({ _id: { $in: chunk } }, { projection: { _id: 1 } }).toArray();
      found.forEach((d) => existing.add(String(d._id)));
    }
    const missing = ids.filter((id) => !existing.has(id)).map((id) => {
      const r = refs.get(id);
      return { requestId: id, seenIn: [...r.seenIn], facts: r.facts };
    });

    const report = {
      generatedAt: new Date().toISOString(),
      stillScheduledForTtlDeletion: ttlByStatus.map((t) => ({ status: t._id, count: t.count, soonestExpireAt: t.soonest })),
      referencedButMissing: { count: missing.length, requests: missing },
      note: "Read-only. Missing requests cannot be rebuilt from these fragments; a full restore needs a database backup.",
    };
    if (asJson) console.log(JSON.stringify(report, null, 2));
    else {
      console.log("Requests still carrying a TTL date:");
      report.stillScheduledForTtlDeletion.forEach((t) => console.log(`  ${t.status}: ${t.count} (soonest ${t.soonestExpireAt && t.soonestExpireAt.toISOString()})`));
      if (!report.stillScheduledForTtlDeletion.length) console.log("  none");
      console.log(`Request ids referenced elsewhere but no longer stored: ${missing.length}`);
      console.log("Run with --json for the per-request fragments.");
    }
    await mongoose.disconnect();
    process.exit(0);
  } catch (err) {
    console.error("Audit failed:", err.message);
    process.exit(1);
  }
})();
