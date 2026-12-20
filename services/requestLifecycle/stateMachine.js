// State machine of the new Request Lifecycle, Simple method (Phase 1).
// Pure: (card state, event, now) -> new card state + effects. No I/O. The service
// (Step 3 on) applies the effects (Lock, holds on other cards, Unit, notifications)
// and writes the card with a compare-and-set on lc.version.
//
// Sources: FD 5.1 stage matrix, 5.2 held cards, 7 holds, 8 Lock, 9 endings,
// 12 completion, 17 transitions T-01 to T-27, T-31, T-41, T-42.
// Not in Phase 1 (Phase 3): failure reports T-28 to T-30, Admin outcome T-32.
// Not in Phase 1 (Phases 4-5): Appointment and Streak transitions.
const { STAGE, FINAL, HOLD, LABEL } = require("./statuses");
const timers = require("./timers");

const { T } = timers;
const COMMITTED_STAGES = Object.freeze([STAGE.SEEKER_SELECTED, STAGE.ARRANGEMENT_CONFIRMED, STAGE.DONATION_STARTED, STAGE.NEEDS_ATTENTION]);

const t = (d) => (d == null ? null : new Date(d).getTime());
const isHeld = (lc) => (lc.holdReasons || []).length > 0;
const hasReason = (lc, r) => (lc.holdReasons || []).includes(r);
const inDecisionWindow = (lc) => lc.label === LABEL.WAITING_FOR_SEEKER_DECISION;
const isFinal = (lc) => !!(lc.final && lc.final.status);
const isCommitted = (lc) => !isFinal(lc) && COMMITTED_STAGES.includes(lc.stage);

const clone = (lc) => JSON.parse(JSON.stringify(lc));
const ok = (lc, effects = []) => ({ ok: true, lc, effects });
const fail = (status, code, extra = {}) => ({ ok: false, status, code, ...extra });

// ------------------------------------------------------------------ helpers
function setDeadline(lc, kind, start, end) {
  lc.deadline = { kind, startedAt: start ? new Date(start) : null, at: end ? new Date(end) : null, pausedRemainingMs: null };
  lc.nextDeadlineAt = end ? new Date(end) : null;
}
function clearDeadline(lc) {
  lc.deadline = { kind: null, startedAt: null, at: null, pausedRemainingMs: null };
  lc.nextDeadlineAt = null;
}
function settleLifetime(lc, now) {
  lc.lifetimeMs = timers.activeLifetimeMs(lc, now);
  lc.lifetimeSince = isHeld(lc) ? null : new Date(now);
}
function bump(lc) {
  lc.version = (lc.version || 0) + 1;
  return lc;
}
function finish(lc, status, now, byKind, cause = null) {
  const out = clone(lc);
  settleLifetime(out, now);
  out.lifetimeSince = null;
  out.stage = null;
  out.label = null;
  out.holdReasons = [];
  out.heldAt = null;
  out.checkIn = { nextAt: null, promptedAt: null, prompts: 0 };
  clearDeadline(out);
  out.final = { status, at: new Date(now), byKind, cause, byUserId: null };
  return bump(out);
}

// Effects a final ending of a committed card has on the rest of the system (FD 8, 9).
const reopenEffects = () => [{ kind: "lock_end" }, { kind: "reactivate_holds" }, { kind: "unit_reopen" }, { kind: "offer_find_another" }];

// ------------------------------------------------------------------ allowed actions
const A = (action, enabled = true, reason = null) => ({ action, enabled, reason: enabled ? null : reason });

/**
 * The actions the server allows `role` on this card now (D-22), with a reason for
 * every disabled one. The app renders exactly this list.
 */
function allowedActions(lc, role, now, ctx = {}) {
  if (isFinal(lc)) return [];
  const held = isHeld(lc);
  const busy = hasReason(lc, HOLD.DONOR_BUSY);
  const win = inDecisionWindow(lc);
  const out = [];
  const seeker = role === "seeker";
  const donor = role === "donor";

  switch (lc.stage) {
    case STAGE.PENDING:
      if (seeker) {
        if (win && !held) {
          const exhausted = timers.lifetimeExhausted(lc, now);
          out.push(A("extend_24h", !exhausted, "LIFETIME_7_DAYS"));
          out.push(A("make_unlimited"));
          out.push(A("remove"));
          out.push(A("find_more_donors"));
        } else {
          out.push(A("cancel_request"));
          if (!held && lc.validity && lc.validity.unlimited && lc.checkIn && lc.checkIn.promptedAt) {
            out.push(A("checkin_still_needed"));
            out.push(A("checkin_no_longer_needed"));
          }
        }
      }
      if (donor) {
        if (!held) out.push(A("accept", !win, "DECISION_WINDOW"));
        out.push(A("cant_help_now"));
        if (busy) out.push(A("release"));
      }
      break;

    case STAGE.ACCEPTED:
      if (seeker) {
        if (win && !held) out.push(A("keep", !timers.lifetimeExhausted(lc, now), "LIFETIME_7_DAYS"));
        out.push(A("no_longer_need"));
      }
      if (donor) {
        if (!held) out.push(A("choose", !win, "DECISION_WINDOW"));
        // On a held Accepted card with Donor Busy only Release is shown (D-59, Q-HOLD-3).
        if (!busy) out.push(A("cant_help_now"));
        if (busy) out.push(A("release"));
      }
      break;

    case STAGE.SEEKER_SELECTED:
      if (seeker) {
        out.push(A("confirm_arrangement"));
        out.push(A("cancel_arrangement"));
      }
      if (donor) out.push(A("cancel_selection"));
      break;

    case STAGE.ARRANGEMENT_CONFIRMED:
      if (seeker) {
        out.push(A("cancel_arrangement"));
        out.push(A("extend_start_time", (lc.t3Extensions || 0) < T.T3_MAX_EXTENSIONS, "MAX_EXTENSIONS"));
      }
      if (donor) {
        out.push(A("donation_started"));
        out.push(A("cant_proceed"));
      }
      break;

    case STAGE.DONATION_STARTED:
      if (seeker) out.push(A("mark_complete"));
      if (donor) {
        const since = t(lc.donationStartedAt);
        const last = t(lc.lastRemindSeekerAt);
        const nowT = t(now);
        let reason = null;
        if (nowT < since + T.D9_REMINDER) reason = "TOO_EARLY";
        else if (last != null && nowT < last + T.REMIND_SEEKER_GAP) reason = "RECENTLY_REMINDED";
        out.push(A("remind_seeker", reason == null, reason));
      }
      break;

    case STAGE.NEEDS_ATTENTION:
      // Statements and the Admin outcome arrive in Phase 3.
      break;
    default:
      break;
  }
  return out;
}

/** Chat state for the card (FD 5.3, blocker TB-2): open | read_only | none. */
function chatState(lc) {
  if (isFinal(lc)) return lc.acceptedAt ? "read_only" : "none";
  if (lc.stage === STAGE.PENDING) return "none";
  if (lc.stage === STAGE.ACCEPTED && hasReason(lc, HOLD.DONOR_BUSY)) return "none";
  return "open";
}

// ------------------------------------------------------------------ user actions
function applyAction(lc, role, action, now, input = {}) {
  if (isFinal(lc)) return fail(409, "REQUEST_CHANGED");
  const allowed = allowedActions(lc, role, now).find((a) => a.action === action);
  if (!allowed) return fail(409, "REQUEST_CHANGED");
  if (!allowed.enabled) return fail(409, "ACTION_DISABLED", { reason: allowed.reason });
  const out = clone(lc);
  const nowD = new Date(now);
  const notifyOther = { kind: "notify", event: action, to: role === "seeker" ? "donor" : "seeker" };

  switch (action) {
    // ---- Pending
    case "accept": // T-02
      out.stage = STAGE.ACCEPTED;
      out.acceptedAt = nowD;
      out.checkIn = { nextAt: null, promptedAt: null, prompts: 0 };
      setDeadline(out, "post_accept", now, timers.postAcceptEnd(now, out.t1ExpiresAt));
      return ok(bump(out), [{ kind: "notify", event: "accepted", to: "seeker" }]);
    case "cant_help_now":
      if (lc.stage === STAGE.PENDING) {
        // T-03: Rejected + 24h block; a held card never reactivates
        return ok(finish(lc, FINAL.REJECTED, now, "donor", input.reason || null), [
          { kind: "rejection_block" },
          { kind: "notify", event: "rejected", to: "seeker" },
          { kind: "offer_find_another" },
        ]);
      }
      // T-15: Withdrawn, no block, the Unit stays open
      return ok(finish(lc, FINAL.WITHDRAWN, now, "donor", input.reason || null), [
        { kind: "notify", event: "withdrawn", to: "seeker" },
        { kind: "offer_find_another" },
      ]);
    case "cancel_request": // T-04
    case "remove": // T-07
    case "checkin_no_longer_needed": // check-in: Cancelled by Seeker (Q-SIM-7)
      return ok(finish(lc, FINAL.CANCELLED_BY_SEEKER, now, "seeker", action), [{ kind: "notify", event: "cancelled_by_seeker", to: "donor" }]);
    case "extend_24h": // T-06
      out.label = null;
      out.t1ExpiresAt = new Date(t(now) + T.EXTEND);
      setDeadline(out, "t1", now, out.t1ExpiresAt);
      return ok(bump(out), [{ kind: "notify", event: "back_to_pending", to: "donor", push: true }]);
    case "make_unlimited": // T-06, Unlimited
      out.label = null;
      out.validity = { ...(out.validity || {}), unlimited: true };
      out.t1ExpiresAt = null;
      setDeadline(out, null, null, null);
      out.checkIn = { nextAt: new Date(t(now) + T.CHECKIN_EVERY), promptedAt: null, prompts: 0 };
      out.nextDeadlineAt = out.checkIn.nextAt;
      return ok(bump(out), [{ kind: "notify", event: "back_to_pending", to: "donor", push: true }]);
    case "checkin_still_needed":
      out.checkIn = { nextAt: new Date(t(now) + T.CHECKIN_EVERY), promptedAt: null, prompts: 0 };
      out.nextDeadlineAt = out.checkIn.nextAt;
      return ok(bump(out), []);
    case "find_more_donors":
      // Adds candidates to the same Unit; this card does not change (C2 p.39).
      return ok(lc, [{ kind: "open_add_another_donor" }]);

    // ---- Accepted
    case "no_longer_need": // T-16
      return ok(finish(lc, FINAL.ENDED_BY_SEEKER, now, "seeker"), [
        { kind: "notify", event: "ended_by_seeker", to: "donor" },
        { kind: "offer_find_another" },
      ]);
    case "keep": // T-18
      out.label = null;
      setDeadline(out, "post_accept", now, timers.afterKeepEnd(now, out.t1ExpiresAt));
      return ok(bump(out), [{ kind: "notify", event: "kept", to: "donor" }]);
    case "choose": // T-14
      out.stage = STAGE.SEEKER_SELECTED;
      out.selectedAt = nowD;
      setDeadline(out, "t2", now, timers.t2End(now));
      return ok(bump(out), [
        { kind: "lock_start" },
        { kind: "hold_donor_other_cards", reason: HOLD.DONOR_BUSY },
        { kind: "hold_unit_candidates", reason: HOLD.UNIT_BEING_ARRANGED },
        { kind: "notify", event: "seeker_selected", to: "seeker" },
      ]);

    // ---- Seeker Selected
    case "confirm_arrangement": // T-20
      out.stage = STAGE.ARRANGEMENT_CONFIRMED;
      out.confirmedAt = nowD;
      setDeadline(out, "t3", now, timers.t3End(now, out.t1ExpiresAt, out.validity && out.validity.unlimited));
      return ok(bump(out), [{ kind: "reveal_contact" }, { kind: "notify", event: "arrangement_confirmed", to: "both" }]);
    case "cancel_selection": // T-21: back to Accepted with a fresh window (D-52)
      out.stage = STAGE.ACCEPTED;
      out.selectedAt = null;
      setDeadline(out, "post_accept", now, timers.afterCancelSelectionEnd(now, out.t1ExpiresAt));
      return ok(bump(out), [{ kind: "lock_end" }, { kind: "reactivate_holds" }, { kind: "notify", event: "selection_cancelled", to: "seeker", inAppOnly: true }]);
    case "cancel_arrangement": // T-22 (seeker)
    case "cant_proceed": // T-22 (donor), one action with two labels (D-36)
      return ok(finish(lc, FINAL.ARRANGEMENT_CANCELLED, now, role, action), [...reopenEffects(), notifyOther]);

    // ---- Arrangement Confirmed
    case "extend_start_time": // T-25
      out.t3Extensions = (out.t3Extensions || 0) + 1;
      setDeadline(out, "t3", now, timers.t3Extended(lc.deadline.at));
      return ok(bump(out), [{ kind: "notify", event: "start_time_extended", to: "donor" }]);
    case "donation_started": // T-24
      out.stage = STAGE.DONATION_STARTED;
      out.donationStartedAt = nowD;
      setDeadline(out, "d9", now, new Date(t(now) + T.D9_NEEDS_ATTENTION));
      return ok(bump(out), [{ kind: "notify", event: "donation_started", to: "both" }]);

    // ---- Donation Started
    case "mark_complete": // T-27
      return ok(finish(lc, FINAL.COMPLETED_SEEKER_CONFIRMED, now, "seeker"), [
        { kind: "lock_end" },
        { kind: "eligibility_90d", from: nowD },
        { kind: "end_donor_held_cards", status: FINAL.DONOR_DONATED_ELSEWHERE },
        { kind: "end_unit_candidates", status: FINAL.UNIT_FILLED },
        { kind: "unit_filled" },
        { kind: "notify", event: "completed", to: "both" },
      ]);
    case "remind_seeker": // REM-RS
      out.lastRemindSeekerAt = nowD;
      return ok(bump(out), [{ kind: "notify", event: "remind_seeker", to: "seeker", push: true }]);

    // ---- held cards
    case "release": // T-12
      return ok(finish(lc, FINAL.RELEASED, now, "donor"), [{ kind: "notify", event: "released", to: "seeker" }, { kind: "offer_find_another" }]);
    default:
      return fail(400, "UNKNOWN_ACTION");
  }
}

// ------------------------------------------------------------------ system triggers
/** The trigger due on this card at `now`, if any (used by the worker, Step 6). */
function dueTrigger(lc, now) {
  if (isFinal(lc) || isHeld(lc)) return null;
  const d = lc.deadline || {};
  const nowT = t(now);
  if (d.at && t(d.at) <= nowT) {
    if (d.kind === "t1") return "t1_lapse";
    if (d.kind === "pending_decision") return "pending_decision_lapse";
    if (d.kind === "post_accept") return "post_accept_lapse";
    if (d.kind === "a2") return "a2_lapse";
    if (d.kind === "t2") return "t2_lapse";
    if (d.kind === "t3") return "t3_lapse";
    if (d.kind === "d9") return "d9_lapse";
  }
  const c = lc.checkIn || {};
  if (lc.stage === STAGE.PENDING && lc.validity && lc.validity.unlimited) {
    if (c.promptedAt && t(c.promptedAt) + T.CHECKIN_ANSWER <= nowT) return c.prompts >= 2 ? "checkin_unanswered" : "checkin_second_prompt";
    if (!c.promptedAt && c.nextAt && t(c.nextAt) <= nowT) return "checkin_prompt";
  }
  return null;
}

function applyTrigger(lc, trigger, now) {
  if (isFinal(lc)) return fail(409, "REQUEST_CHANGED");
  if (dueTrigger(lc, now) !== trigger) return fail(409, "NOT_DUE");
  const out = clone(lc);
  switch (trigger) {
    case "t1_lapse": // T-05
      out.label = LABEL.WAITING_FOR_SEEKER_DECISION;
      setDeadline(out, "pending_decision", now, new Date(t(now) + T.DECISION_WINDOW));
      return ok(bump(out), [{ kind: "notify", event: "pending_decision", to: "seeker" }]);
    case "pending_decision_lapse": // T-08
    case "a2_lapse": // T-19
      return ok(finish(lc, FINAL.EXPIRED, now, "system", trigger), [
        { kind: "notify", event: "expired", to: "seeker", donorInAppOnly: true },
        { kind: "offer_find_another" },
      ]);
    case "post_accept_lapse": // T-17
      out.label = LABEL.WAITING_FOR_SEEKER_DECISION;
      setDeadline(out, "a2", now, new Date(t(now) + T.DECISION_WINDOW));
      return ok(bump(out), [{ kind: "notify", event: "a2_opened", to: "seeker" }]);
    case "t2_lapse": // T-23
      return ok(finish(lc, FINAL.CONFIRMATION_TIME_ENDED, now, "system"), [...reopenEffects(), { kind: "notify", event: "confirmation_time_ended", to: "both" }]);
    case "t3_lapse": // T-26
      return ok(finish(lc, FINAL.DONATION_NOT_STARTED, now, "system"), [...reopenEffects(), { kind: "notify", event: "donation_not_started", to: "both" }]);
    case "d9_lapse": // T-31
      out.stage = STAGE.NEEDS_ATTENTION;
      out.needsAttentionAt = new Date(now);
      clearDeadline(out);
      return ok(bump(out), [{ kind: "notify", event: "needs_attention", to: "both" }, { kind: "prompt_donor_release" }]);
    case "checkin_prompt":
      out.checkIn = { ...(out.checkIn || {}), promptedAt: new Date(now), prompts: 1 };
      out.nextDeadlineAt = new Date(t(now) + T.CHECKIN_ANSWER);
      return ok(bump(out), [{ kind: "notify", event: "checkin", to: "seeker" }]);
    case "checkin_second_prompt":
      out.checkIn = { ...(out.checkIn || {}), promptedAt: new Date(now), prompts: 2 };
      out.nextDeadlineAt = new Date(t(now) + T.CHECKIN_ANSWER);
      return ok(bump(out), [{ kind: "notify", event: "checkin_second", to: "seeker" }]);
    case "checkin_unanswered": // T-42
      return ok(finish(lc, FINAL.EXPIRED, now, "system", trigger), [{ kind: "notify", event: "expired", to: "seeker" }]);
    default:
      return fail(400, "UNKNOWN_TRIGGER");
  }
}

// ------------------------------------------------------------------ holds (FD 7)
/** T-09 / T-10: add a hold reason; the running countdown and the lifetime pause. */
function addHold(lc, reason, now) {
  if (isFinal(lc) || isCommitted(lc)) return fail(409, "REQUEST_CHANGED");
  if (![STAGE.PENDING, STAGE.ACCEPTED].includes(lc.stage)) return fail(409, "REQUEST_CHANGED");
  if (hasReason(lc, reason)) return ok(lc, []);
  const out = clone(lc);
  const first = !isHeld(lc);
  if (first) {
    settleLifetime(out, now);
    out.lifetimeSince = null;
    if (out.deadline && out.deadline.at) {
      out.deadline.pausedRemainingMs = Math.max(0, t(out.deadline.at) - t(now));
    }
    out.nextDeadlineAt = null;
    out.heldAt = new Date(now);
  }
  out.holdReasons = [...(out.holdReasons || []), reason];
  out.lifetimeSince = null;
  // One recorded event when the card goes On Hold; nothing for a second reason (D-55 E).
  const effects = first ? [{ kind: "notify", event: "on_hold", to: reason === HOLD.DONOR_BUSY ? "seeker" : "donor" }] : [];
  return ok(bump(out), effects);
}

/** T-11: clear a reason; when the last one clears the card resumes (FD 7 table). */
function clearHold(lc, reason, now) {
  if (isFinal(lc) || !hasReason(lc, reason)) return ok(lc, []);
  const out = clone(lc);
  out.holdReasons = out.holdReasons.filter((r) => r !== reason);
  if (isHeld(out)) return ok(bump(out), []); // one of two reasons cleared: nothing sent
  out.heldAt = null;
  out.lifetimeSince = new Date(now);
  const d = out.deadline || {};
  const kind = d.kind;
  if (kind === "t1" || kind === "post_accept") {
    setDeadline(out, kind, now, timers.resumeEnd(now, d.pausedRemainingMs));
  } else if (kind === "pending_decision" || kind === "a2") {
    // A fresh 12h; the A2 reminder count restarts (Q-SIM-8, D-53 A2-4, D-54)
    setDeadline(out, kind, now, new Date(t(now) + T.DECISION_WINDOW));
  } else {
    // Unlimited Pending: no countdown; the check-in clock continues.
    out.nextDeadlineAt = out.checkIn && out.checkIn.nextAt ? out.checkIn.nextAt : null;
  }
  return ok(bump(out), [{ kind: "notify", event: "active_again", to: "both" }]);
}

/** T-13, T-41: system endings of a card that is not committed. */
function endBySystem(lc, status, now) {
  if (isFinal(lc)) return fail(409, "REQUEST_CHANGED");
  if (isCommitted(lc)) return fail(409, "COMMITTED");
  const allowedStatuses = [FINAL.UNIT_FILLED, FINAL.DONOR_DONATED_ELSEWHERE, FINAL.ACCOUNT_CLOSED];
  if (!allowedStatuses.includes(status)) return fail(400, "UNKNOWN_ENDING");
  return ok(finish(lc, status, now, "system"), [{ kind: "notify", event: status, to: "both" }]);
}

// ------------------------------------------------------------------ creation (T-01)
/** The `lc` of a new Simple card (T-01). Preconditions are checked by requestability. */
function newSimpleCard({ parentRequestId, unitId, validity = {}, now }) {
  const unlimited = !!validity.unlimited;
  const lc = {
    method: "simple",
    parentRequestId,
    unitId,
    stage: STAGE.PENDING,
    label: null,
    holdReasons: [],
    heldAt: null,
    validity: { hours: unlimited ? null : validity.hours || 24, unlimited },
    t1ExpiresAt: timers.t1Expiry(now, validity),
    lifetimeMs: 0,
    lifetimeSince: new Date(now),
    acceptedAt: null,
    selectedAt: null,
    confirmedAt: null,
    donationStartedAt: null,
    needsAttentionAt: null,
    t3Extensions: 0,
    lastRemindSeekerAt: null,
    checkIn: { nextAt: unlimited ? new Date(t(now) + T.CHECKIN_EVERY) : null, promptedAt: null, prompts: 0 },
    final: { status: null, at: null, byKind: null, cause: null, byUserId: null },
    version: 0,
  };
  if (unlimited) {
    setDeadline(lc, null, null, null);
    lc.nextDeadlineAt = lc.checkIn.nextAt;
  } else {
    setDeadline(lc, "t1", now, lc.t1ExpiresAt);
  }
  return lc;
}

module.exports = {
  COMMITTED_STAGES,
  isHeld,
  isFinal,
  isCommitted,
  inDecisionWindow,
  allowedActions,
  chatState,
  applyAction,
  dueTrigger,
  applyTrigger,
  addHold,
  clearHold,
  endBySystem,
  newSimpleCard,
};
