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
    const erased = await require("./privacy").runDaily({ now });
    const { identityDays } = await require("./settings").forPlatform();
    const pictures = await require("../organizations/identityFiles").eraseOld({ days: identityDays, now });
    if (pictures) console.log(`[blood-bank] ${pictures} identity picture(s) deleted`);
    if (erased) console.log(`[blood-bank] personal details removed from ${erased} closed request(s)`);
    if (expired || check.branches || check.failed) console.log(`[blood-bank] daily: ${expired} bag(s) expired, ${check.branches} branch(es) checked, ${check.problems} difference(s)${check.failed ? `, ${check.failed} not checked` : ""}`);
    return { expired, ...check };
  } catch (err) {
    console.error("[blood-bank] daily job error:", err.message);
    return null;
  } finally {
    running = false;
  }
}

let closing = false;
/** Closes requests nobody answered and holds nobody collected, and sends reminders and alerts. */
async function runMinute({ now = Date.now() } = {}) {
  if (!isOn() || closing) return null;
  closing = true;
  try {
    await ready();
    const requests = require("./requests");
    const closed = await requests.runDue({ now });
    await requests.remindDue({ now });
    await require("./alerts").sendPending({ now });
    if (closed) console.log(`[blood-bank] closed ${closed} request(s)`);
    return closed;
  } catch (err) {
    console.error("[blood-bank] request job error:", err.message);
    return null;
  } finally {
    closing = false;
  }
}

function init() {
  if (!isOn()) return;
  cron.schedule("* * * * *", () => runMinute());
  // 00:05 in Pakistan (19:05 UTC), just after bags with today's date expired. The hourly run
  // tidies bags whose label has a time; the check itself runs once a day.
  cron.schedule("5 * * * *", () => runDaily());
  setTimeout(() => runDaily(), 45000).unref?.();
}

module.exports = { init, runDaily, runMinute };
