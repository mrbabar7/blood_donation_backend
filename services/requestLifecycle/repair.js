// Finishes what an interrupted server run left half done (FD 7, 8, 16).
//
// A transition is several writes: the card first, then the Lock, the Unit and the other
// cards. If the server stops in between, a donor could stay locked, or a card could stay
// On Hold, with nothing left to end it. This pass runs from the worker, looks only at
// states older than GRACE_MS (a transition still running is never touched), and applies
// the same effects the transition would have applied. Every write is conditional, so
// running it twice, or on two servers, changes nothing more.
const sm = require("./stateMachine");
const { FINAL, HOLD } = require("./statuses");

const GRACE_MS = 2 * 60 * 1000;
const BATCH = 500;
const COMPLETED = [FINAL.COMPLETED_SEEKER_CONFIRMED, FINAL.COMPLETED_ADMIN_VERIFIED];

function createRepair({ repo, clock, applyEffects, changeCard }) {
  /** The effects that end a commitment whose card is no longer committed. */
  async function effectsFor(card) {
    if (!COMPLETED.includes(card.lc.final && card.lc.final.status)) return [{ kind: "lock_end" }, { kind: "reactivate_holds" }];
    const effects = [];
    if (!(await repo.hasDonationLog(card._id))) effects.push({ kind: "eligibility_90d", from: card.lc.donationStartedAt || card.lc.final.at });
    return [
      ...effects,
      { kind: "end_donor_held_cards", status: FINAL.DONOR_DONATED_ELSEWHERE },
      { kind: "end_unit_candidates", status: FINAL.UNIT_FILLED },
      { kind: "unit_filled" },
      { kind: "lock_end" },
    ];
  }

  /** Locks whose card has ended, or never became committed. */
  async function repairLocks(now) {
    let fixed = 0;
    for (const donor of await repo.listCommittedDonors(BATCH)) {
      const card = await repo.getCard(donor.commitmentCardId);
      if (card && sm.isCommitted(card.lc)) continue;
      if (card && now - new Date(card.updatedAt || 0) < GRACE_MS) continue;
      if (card) await applyEffects(card, await effectsFor(card), now);
      else await repo.releaseLock(donor._id, donor.commitmentCardId);
      fixed += 1;
    }
    return fixed;
  }

  /** Cards On Hold for a commitment that no longer exists. */
  async function repairHolds(now) {
    let fixed = 0;
    for (const card of await repo.listCardsHeldBefore(new Date(now.getTime() - GRACE_MS), BATCH)) {
      const reasons = card.lc.holdReasons || [];
      if (reasons.includes(HOLD.DONOR_BUSY)) {
        const donor = await repo.getDonor(card.donorId);
        if (donor && !donor.commitmentCardId && (await changeCard(card._id, (lc) => sm.clearHold(lc, HOLD.DONOR_BUSY, now), "v2_resume_donor_busy", now))) fixed += 1;
      }
      if (reasons.includes(HOLD.UNIT_BEING_ARRANGED)) {
        const unit = await repo.getUnit(card.lc.unitId);
        const change =
          unit && unit.state === "open"
            ? [(lc) => sm.clearHold(lc, HOLD.UNIT_BEING_ARRANGED, now), "v2_resume_unit_being_arranged"]
            : unit && unit.state === "filled"
              ? [(lc) => sm.endBySystem(lc, FINAL.UNIT_FILLED, now), "v2_end_unit_filled"]
              : null;
        if (change && (await changeCard(card._id, change[0], change[1], now))) fixed += 1;
      }
    }
    return fixed;
  }

  /** One pass. Returns how many states were put right. */
  async function repairInterrupted() {
    const now = clock();
    return (await repairLocks(now)) + (await repairHolds(now));
  }

  return { repairInterrupted };
}

module.exports = { createRepair, GRACE_MS };
