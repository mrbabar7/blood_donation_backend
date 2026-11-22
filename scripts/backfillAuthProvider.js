// Usage:  node scripts/backfillAuthProvider.js            (writes)
//         node scripts/backfillAuthProvider.js --dry-run  (counts only)
// Sets User.authProvider on accounts created before the field existed, using
// the same derivation as utils/authProvider.js. Idempotent: only touches users
// whose authProvider is missing/null. Optional - the API derives the value on
// the fly and also persists it the first time a profile is read.
require("dotenv").config();
const mongoose = require("mongoose");
const User = require("../models/userMode");
const { deriveAuthProvider } = require("../utils/authProvider");

(async () => {
  const dry = process.argv.includes("--dry-run");
  try {
    await mongoose.connect(process.env.MONGO_URI);
    const cursor = User.find({ authProvider: null }).select("password googleId phone authProvider").lean().cursor();
    const counts = { google: 0, manual: 0, phone: 0 };
    let ops = [];
    for await (const u of cursor) {
      const p = deriveAuthProvider(u);
      counts[p] += 1;
      ops.push({ updateOne: { filter: { _id: u._id, authProvider: null }, update: { $set: { authProvider: p } } } });
      if (!dry && ops.length >= 500) { await User.bulkWrite(ops); ops = []; }
    }
    if (!dry && ops.length) await User.bulkWrite(ops);
    console.log(`${dry ? "[dry-run] would set" : "Set"} authProvider ->`, counts);
    process.exit(0);
  } catch (err) {
    console.error("Backfill failed:", err.message);
    process.exit(1);
  }
})();
