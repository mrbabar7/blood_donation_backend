// Removes what the replaced systems left in the TESTING database: requests from before the
// Request Lifecycle with their messages, calls, flags, logs and notifications, listings from
// the old registration forms with their reservations, and stored settings nothing reads.
//
//   node scripts/removeOldData.js
//        Shows the server, the database and what would be deleted. Changes nothing.
//   node scripts/removeOldData.js --apply --host=<server> --db=<database>
//        Deletes it. Both names must match the database this is connected to.
//
// Current requests, chats, organizations, accounts and donors are never touched. Safe to
// run again: the second run finds nothing.
const mongoose = require("mongoose");

const OLD_REQUEST = { engine: { $ne: "v2" } };
const OLD_LISTING = { organizationId: null };
const LISTINGS = ["bloodbanks", "ambulances", "hospitals"];
const GONE_COLLECTIONS = ["nominations", "providers"];
const GONE_SCREENS = /^\/(my-directories|register-organization|manage-stock|bank-reservations)/;
const GONE_FIELDS = [
  ["users", ["quietHours"]],
  ["donors", ["activeDonationRequestId", "acceptBlockedUntil"]],
  ["donationrequests", ["status"]],
  ["organizationapplications", ["legacyListingId"]],
];

async function cleanup(db, { apply = false } = {}) {
  const report = [];
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const remove = async (label, name, filter) => {
    if (!existing.has(name)) return;
    const n = apply ? (await db.collection(name).deleteMany(filter)).deletedCount : await db.collection(name).countDocuments(filter);
    report.push([label, n]);
  };
  const idsOf = async (name, filter) => (existing.has(name) ? (await db.collection(name).find(filter).project({ _id: 1 }).toArray()).map((d) => d._id) : []);

  // What belongs to an old request goes first, so a stopped run can simply be started again.
  const requests = await idsOf("donationrequests", OLD_REQUEST);
  const either = [...requests, ...requests.map(String)];
  await remove("messages of old requests", "messages", { requestId: { $in: requests } });
  await remove("calls of old requests", "calls", { requestId: { $in: requests } });
  await remove("chat flags of old requests", "chatflags", { requestId: { $in: requests } });
  await remove("donation logs of old requests", "donationlogs", { requestId: { $in: requests } });
  await remove("recorded steps of old requests", "requestevents", { requestId: { $in: requests } });
  await remove("notifications of old requests and removed screens", "notifications", {
    $or: [{ "data.requestId": { $in: either } }, { "params.requestId": { $in: either } }, { "data.params.requestId": { $in: either } }, { link: GONE_SCREENS }],
  });
  await remove("old requests", "donationrequests", OLD_REQUEST);

  const banks = await idsOf("bloodbanks", OLD_LISTING);
  await remove("reservations at old blood bank listings", "bankreservations", { bankId: { $in: banks } });
  for (const name of LISTINGS) await remove(`old listings: ${name}`, name, OLD_LISTING);

  for (const [name, fields] of GONE_FIELDS) {
    if (!existing.has(name)) continue;
    const filter = { $or: fields.map((f) => ({ [f]: { $exists: true } })), ...(name === "donationrequests" ? { engine: "v2" } : {}) };
    const n = apply
      ? (await db.collection(name).updateMany(filter, { $unset: Object.fromEntries(fields.map((f) => [f, ""])) })).modifiedCount
      : await db.collection(name).countDocuments(filter);
    report.push([`${name} with unused ${fields.join(", ")}`, n]);
  }

  for (const name of GONE_COLLECTIONS) {
    if (!existing.has(name)) continue;
    report.push([`unused collection: ${name}`, await db.collection(name).countDocuments({})]);
    if (apply) await db.collection(name).drop();
  }

  // Indexes of the old request fields.
  if (existing.has("donationrequests")) {
    const used = (ix) => Object.keys(ix.key).every((k) => !["status", "expireAt", "expiresAt", "nextReminderAt", "requestedAt", "completedAt", "releasedAt", "onHoldByRequestId"].includes(k));
    const old = (await db.collection("donationrequests").indexes()).filter((ix) => ix.name !== "_id_" && !used(ix));
    if (apply) for (const ix of old) await db.collection("donationrequests").dropIndex(ix.name);
    report.push(["old request indexes", old.length]);
  }
  return report;
}

/** Refuses to delete unless both names were typed as the first run printed them. */
function confirmTarget(argv, target) {
  const arg = (k) => (argv.find((a) => a.startsWith(`--${k}=`)) || "").slice(k.length + 3);
  if (!argv.includes("--apply")) return { apply: false };
  if (arg("db") !== target.db || arg("host") !== target.host) throw new Error(`Nothing was deleted. To delete, add: --apply --host=${target.host} --db=${target.db}`);
  return { apply: true };
}

async function main() {
  require("dotenv").config();
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is not set.");
  await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
  try {
    const target = { host: mongoose.connection.host, db: mongoose.connection.db.databaseName };
    console.log(`Server:   ${target.host}\nDatabase: ${target.db}\nRailway:  ${process.env.RAILWAY_ENVIRONMENT_NAME || "not running on Railway"} / ${process.env.RAILWAY_SERVICE_NAME || "-"}\n`);
    const { apply } = confirmTarget(process.argv.slice(2), target);
    for (const [label, n] of await cleanup(mongoose.connection.db, { apply })) console.log(`${String(n).padStart(7)}  ${label}`);
    console.log(apply ? "\nDeleted." : `\nNothing was changed. If this is the testing database, delete with:\n  node scripts/removeOldData.js --apply --host=${target.host} --db=${target.db}`);
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { cleanup, confirmTarget };
