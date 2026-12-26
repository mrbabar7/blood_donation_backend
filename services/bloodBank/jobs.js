// Background work of the new Blood Bank. Does nothing while the switch is off.
const cron = require("node-cron");
const { isOn, ready } = require("./switch");

let running = false;
/** Closes expired bags, then checks the records. Safe to run again at any time. */
async function runDaily({ now = Date.now() } = {}) {
  if (!isOn() || running) return null;
  running = true;
  try {
    await ready();
    const expired = await require("./stock").expireDue({ now });
    const check = await require("./reconcile").runDaily({ now });
    if (expired || check.branches || check.failed) console.log(`[blood-bank] daily: ${expired} bag(s) expired, ${check.branches} branch(es) checked, ${check.problems} difference(s)${check.failed ? `, ${check.failed} not checked` : ""}`);
    return { expired, ...check };
  } catch (err) {
    console.error("[blood-bank] daily job error:", err.message);
    return null;
  } finally {
    running = false;
  }
}

function init() {
  if (!isOn()) return;
  // 00:05 in Pakistan (19:05 UTC), just after bags with today's date expired. The hourly run
  // tidies bags whose label has a time; the check itself runs once a day.
  cron.schedule("5 * * * *", () => runDaily());
  setTimeout(() => runDaily(), 45000).unref?.();
}

module.exports = { init, runDaily };
