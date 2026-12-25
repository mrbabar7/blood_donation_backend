// The one worker of the new Request Lifecycle (FD 6; Step 6). Each tick reads the
// cards whose `lc.nextDeadlineAt` has passed (partial index, so only due
// cards are scanned) and runs the single trigger due on each: T1 lapse, decision
// windows, post-Accept window, A2, T2, T3, D-9 and the Unlimited check-ins.
//
// Safe to run on several instances, or twice: every change is a compare-and-set on
// the card's version, so a card another instance already moved is skipped.
const INTERVAL_MS = 60 * 1000;
const BATCH = 100;
const MAX_BATCHES = 10;
const REPAIR_EVERY = 5;

function createLifecycleWorker({ repo, service, clock = () => new Date(), log = console }) {
  let running = false;
  let passes = 0;

  /** One pass over due cards. Returns how many triggers ran. */
  async function tick() {
    if (running) return 0; // never overlap with ourselves
    running = true;
    let ran = 0;
    try {
      const seen = new Set();
      for (let b = 0; b < MAX_BATCHES; b += 1) {
        const due = (await repo.listDueCards(clock(), BATCH)).filter((c) => !seen.has(String(c._id)));
        if (!due.length) break;
        for (const c of due) {
          seen.add(String(c._id));
          try {
            const r = await service.runDueTrigger(c._id);
            if (r && r.ok && r.trigger) ran += 1;
          } catch (err) {
            log.error(`[lifecycle v2] trigger failed for ${c._id}:`, err && err.message);
          }
        }
        if (due.length < BATCH) break;
      }
      // Streak campaigns (T-35, T-37, the Unlimited check-in)
      if (typeof repo.listDueCampaigns === "function" && typeof service.runCampaignTrigger === "function") {
        const campSeen = new Set();
        for (let b = 0; b < MAX_BATCHES; b += 1) {
          const due = (await repo.listDueCampaigns(clock(), BATCH)).filter((c) => !campSeen.has(String(c._id)));
          if (!due.length) break;
          for (const c of due) {
            campSeen.add(String(c._id));
            try {
              const r = await service.runCampaignTrigger(c._id);
              if (r && r.ok && r.trigger) ran += 1;
            } catch (err) {
              log.error(`[lifecycle v2] campaign trigger failed for ${c._id}:`, err && err.message);
            }
          }
          if (due.length < BATCH) break;
        }
      }
      // Reminders (FD 6.4), once per deadline value
      let sent = 0;
      const remindSeen = new Set();
      for (let b = 0; b < MAX_BATCHES; b += 1) {
        const due = (await repo.listDueReminderCards(clock(), BATCH)).filter((c) => !remindSeen.has(String(c._id)));
        if (!due.length) break;
        for (const c of due) {
          remindSeen.add(String(c._id));
          try {
            sent += await service.sendDueReminders(c._id);
          } catch (err) {
            log.error(`[lifecycle v2] reminder failed for ${c._id}:`, err && err.message);
          }
        }
        if (due.length < BATCH) break;
      }
      // Evidence retention (FD 13): files of cases past their 12 months, never on hold
      let purged = 0;
      if (typeof service.purgeExpiredEvidence === "function") {
        try {
          purged = await service.purgeExpiredEvidence();
        } catch (err) {
          log.error("[lifecycle v2] evidence retention failed:", err && err.message);
        }
      }
      // Users refused by the donor contact limit who can send again now
      if (typeof service.notifySendLimitOpen === "function") {
        try {
          sent += await service.notifySendLimitOpen();
        } catch (err) {
          log.error("[lifecycle v2] send limit notices failed:", err && err.message);
        }
      }
      // States a stopped server left half done, every fifth pass
      let repaired = 0;
      if (typeof service.repairInterrupted === "function" && passes % REPAIR_EVERY === 0) {
        try {
          repaired = await service.repairInterrupted();
        } catch (err) {
          log.error("[lifecycle v2] repair failed:", err && err.message);
        }
      }
      passes += 1;
      if (ran || sent || purged || repaired) log.log(`[lifecycle v2] triggers=${ran} reminders=${sent} evidenceDeleted=${purged} repaired=${repaired}`);
      return ran;
    } finally {
      running = false;
    }
  }

  let timer = null;
  function start(intervalMs = INTERVAL_MS) {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((err) => log.error("[lifecycle v2] worker tick failed:", err && err.message));
    }, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }
  return { tick, start, stop };
}

/** Production wiring: Mongo repository and the real service. */
function initLifecycleWorker() {
  const { createMongoRepo } = require("./repo");
  const { createRequestLifecycleService } = require("./service");
  const inApp = require("./inApp");
  const { createPush } = require("./push");
  const { createCloudinaryEvidenceStorage } = require("./evidenceStorage");
  const repo = createMongoRepo();
  const service = createRequestLifecycleService({ repo, inApp, push: createPush(), storage: createCloudinaryEvidenceStorage(), onDonorChange: require("../availabilityAlerts").recheckDonorAlerts });
  const worker = createLifecycleWorker({ repo, service });
  worker.start();
  return worker;
}

module.exports = { createLifecycleWorker, initLifecycleWorker, INTERVAL_MS };
