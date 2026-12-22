// READ-ONLY report of NGO data left in a database after NGO was removed from the product.
//
//   node scripts/countNgoRecords.js
//
// It never writes, updates or deletes anything. It prints:
//   - how many documents remain in the old `ngos` collection (all, verified, archived "Partner"
//     records, with a photo), and the first 50 of them (id, name, type, status, owner id, created);
//   - how many Hospital listings still carry the old ownership label "Trust / NGO" and how many
//     Blood Bank listings carry "NGO-run" (both labels were renamed in the app).
// Deleting anything it finds needs the owner's approval first and is a separate, explicit step.
require("dotenv").config();
const mongoose = require("mongoose");

const OLD_HOSPITAL_LABEL = "Trust / NGO";
const OLD_BANK_LABEL = "NGO-run";
const LIST_LIMIT = 50;

/** Builds the report from a MongoDB `Db` handle. Exported for tests. */
async function buildReport(db) {
  const names = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const report = { ngoCollectionExists: names.has("ngos"), ngos: null, labels: {} };

  if (report.ngoCollectionExists) {
    const col = db.collection("ngos");
    const [total, verified, archived, withImage, rows] = await Promise.all([
      col.countDocuments({}),
      col.countDocuments({ isVerified: true }),
      col.countDocuments({ archived: true }),
      col.countDocuments({ image: { $type: "string", $ne: "" } }),
      col
        .find({})
        .project({ name: 1, formType: 1, orgType: 1, isVerified: 1, isSuspended: 1, archived: 1, user: 1, createdAt: 1 })
        .sort({ createdAt: 1 })
        .limit(LIST_LIMIT)
        .toArray(),
    ]);
    report.ngos = {
      total,
      verified,
      archived,
      withImage,
      listed: rows.map((r) => ({
        id: String(r._id),
        name: r.name || "",
        formType: r.formType || "",
        orgType: r.orgType || "",
        isVerified: !!r.isVerified,
        isSuspended: !!r.isSuspended,
        archived: !!r.archived,
        ownerId: r.user ? String(r.user) : "",
        createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : "",
      })),
    };
  }

  report.labels.hospitalsWithOldLabel = names.has("hospitals")
    ? await db.collection("hospitals").countDocuments({ orgType: OLD_HOSPITAL_LABEL })
    : 0;
  report.labels.bloodBanksWithOldLabel = names.has("bloodbanks")
    ? await db.collection("bloodbanks").countDocuments({ orgType: OLD_BANK_LABEL })
    : 0;
  return report;
}

function printReport(r) {
  if (!r.ngoCollectionExists) console.log("ngos collection: not present (no NGO records).");
  else {
    const n = r.ngos;
    console.log(`ngos collection: ${n.total} record(s); ${n.verified} verified, ${n.archived} archived, ${n.withImage} with a photo.`);
    n.listed.forEach((x) =>
      console.log(`  ${x.id}  ${x.name}  type=${x.formType || "-"}/${x.orgType || "-"}  verified=${x.isVerified}  archived=${x.archived}  owner=${x.ownerId || "-"}  created=${x.createdAt || "-"}`),
    );
    if (n.total > n.listed.length) console.log(`  … ${n.total - n.listed.length} more not listed.`);
  }
  console.log(`hospitals with orgType "${OLD_HOSPITAL_LABEL}": ${r.labels.hospitalsWithOldLabel}`);
  console.log(`blood banks with orgType "${OLD_BANK_LABEL}": ${r.labels.bloodBanksWithOldLabel}`);
  console.log("Nothing was changed.");
}

async function main() {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error("Set MONGO_URI to the database you want to inspect.");
  await mongoose.connect(uri);
  try {
    printReport(await buildReport(mongoose.connection.db));
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { buildReport, OLD_HOSPITAL_LABEL, OLD_BANK_LABEL };
