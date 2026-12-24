const cron = require("node-cron");
const { reconcileExpiredRecoveries } = require("./donorAvailabilityService");
const { sweepAlerts } = require("./availabilityAlerts");

// Every 15 minutes: donors whose recovery window ended go back to available, then
// every waiting availability alert is checked: it is sent once its donor can take a
// request. Alerts are also checked right after a change on the donor
// (recheckDonorAlerts); this pass covers what only time changes. Also runs once shortly
// after boot so a server that was down when a window ended catches up.
// Profile views and request sends reconcile on read as well, so this job only
// bounds how stale the SEARCH LISTS can be.
let running = false;
async function run() {
  if (running) return;
  running = true;
  try {
    const n = await reconcileExpiredRecoveries();
    if (n > 0) console.log(`[availability] ${n} donor(s) returned to available`);
    const sent = await sweepAlerts();
    if (sent > 0) console.log(`[availability] ${sent} alert(s) sent`);
  } catch (err) {
    console.error("[availability] cron error:", err.message);
  } finally {
    running = false;
  }
}

const initDonorAvailabilityCron = () => {
  cron.schedule("*/15 * * * *", run);
  setTimeout(run, 15000).unref?.();
};

module.exports = initDonorAvailabilityCron;
module.exports.run = run;
