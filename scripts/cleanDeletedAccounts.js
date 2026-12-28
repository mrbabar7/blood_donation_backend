// Usage:  node scripts/cleanDeletedAccounts.js          (counts only, changes nothing)
//         node scripts/cleanDeletedAccounts.js --write  (applies the rules)
// Applies the rules of services/accountErasure.js to accounts that were deleted before
// those rules existed: their name, phone and address may still be on old records.
// Safe to run again. It can't be undone, so take a backup first.
require("dotenv").config();
const mongoose = require("mongoose");
const { forgottenPeople, eraseShared, removeOwn } = require("../services/accountErasure");

(async () => {
  const write = process.argv.includes("--write");
  let failed = 0;
  try {
    await mongoose.connect(process.env.MONGO_URI);
    const ids = await forgottenPeople();
    console.log(`${ids.length} deleted accounts still have records.${write ? "" : " Nothing was changed (add --write to clean them)."}`);
    for (const id of write ? ids : []) {
      const person = { _id: new mongoose.Types.ObjectId(id) };
      try {
        await eraseShared(person, new Date());
        await removeOwn(person);
      } catch (err) {
        failed += 1;
        console.error(`Account ${id} not cleaned:`, err.message);
      }
    }
    if (write) console.log(`Cleaned ${ids.length - failed} accounts, ${failed} failed.`);
    process.exit(failed ? 1 : 0);
  } catch (err) {
    console.error("Cleanup failed:", err.message);
    process.exit(1);
  }
})();
