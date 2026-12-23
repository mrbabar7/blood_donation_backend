const cron = require("node-cron");
const { runLicenceExpiry } = require("./review");

// Daily at 02:10 Pakistan time (21:10 UTC): suspend verified organizations whose licence
// expired and warn owners 30 days ahead (feature F2). Also runs shortly after boot so a
// server that was down at the scheduled time catches up. Safe to run repeatedly.
let running = false;
async function run() {
  if (running) return;
  running = true;
  try {
    const r = await runLicenceExpiry();
    if (r.suspended || r.warned) console.log(`[licence-expiry] suspended ${r.suspended}, warned ${r.warned}`);
    // Pending reservations at old (unverified) blood bank listings are closed with a notice.
    const l = await require("./listing").closeLegacyReservations();
    if (l.closed) console.log(`[legacy-listings] closed ${l.closed} pending reservation(s)`);
    // Blood batches past their expiry date leave stock, and public levels follow (F6).
    const e = await require("./inventory").expireLots();
    if (e.expired) console.log(`[inventory] expired ${e.expired} batch(es) at ${e.branches} branch(es)`);
  } catch (err) {
    console.error("[licence-expiry] error:", err.message);
  } finally {
    running = false;
  }
}

// Every 15 minutes: reservations nobody answered in time, and holds that ran out (F8).
let reservationsRunning = false;
async function runReservations() {
  if (reservationsRunning) return;
  reservationsRunning = true;
  try {
    const r = await require("./reservations").expireDue();
    if (r.expired) console.log(`[reservations] closed ${r.expired} expired reservation(s)`);
  } catch (err) {
    console.error("[reservations] error:", err.message);
  } finally {
    reservationsRunning = false;
  }
}

// Every minute: ambulance requests nobody answered in time, so the requester is told to
// try another service or call 1122 (reads also expire them, so this is a safety net).
let tripsRunning = false;
async function runTrips() {
  if (tripsRunning) return;
  tripsRunning = true;
  try {
    const n = await require("./trips").expireDue();
    if (n) console.log(`[ambulance] expired ${n} unanswered request(s)`);
  } catch (err) {
    console.error("[ambulance] error:", err.message);
  } finally {
    tripsRunning = false;
  }
}

// Every 5 minutes: hospital requests nobody answered, bed holds that ran out and
// appointments left open long after their time (reads also do this).
let careRunning = false;
async function runCareRequests() {
  if (careRunning) return;
  careRunning = true;
  try {
    const n = await require("./careRequests").expireDue();
    if (n) console.log(`[hospital] closed ${n} request(s)`);
  } catch (err) {
    console.error("[hospital] error:", err.message);
  } finally {
    careRunning = false;
  }
}

const initLicenceExpiryCron = () => {
  cron.schedule("10 21 * * *", run, { timezone: "UTC" });
  cron.schedule("*/15 * * * *", runReservations);
  cron.schedule("* * * * *", runTrips);
  cron.schedule("*/5 * * * *", runCareRequests);
  setTimeout(run, 30000).unref?.();
};

module.exports = initLicenceExpiryCron;
module.exports.run = run;
module.exports.runReservations = runReservations;
module.exports.runTrips = runTrips;
module.exports.runCareRequests = runCareRequests;
