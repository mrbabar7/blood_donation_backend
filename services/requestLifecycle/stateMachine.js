// State machine of the new Request Lifecycle, Simple method (Phase 1).
// Pure: (card state, event, now) -> new card state + effects. No I/O. The service
// (Step 3 on) applies the effects (Lock, holds on other cards, Unit, notifications)
// and writes the card with a compare-and-set on lc.version.
//
// Sources: FD 5.1 stage matrix, 5.2 held cards, 7 holds, 8 Lock, 9 endings,
// 12 completion, 17 transitions T-01 to T-27, T-31, T-41, T-42.
// Failure reports T-28 to T-30, Needs Attention statements and the Admin outcome
// T-32 (FD 12, 13) complete the Simple lifecycle.
// Streak (FD 11) and Appointment (FD 10) cards follow the same stage rules with their
// own timers: the shared Campaign Deadline, or the appointment cutoff and date end.
const { STAGE, FINAL, HOLD, LABEL } = require("./statuses");
const timers = require("./timers");

const { T } = timers;
const COMMITTED_STAGES = Object.freeze([STAGE.SEEKER_SELECTED, STAGE.ARRANGEMENT_CONFIRMED, STAGE.DONATION_STARTED, STAGE.NEEDS_ATTENTION]);

const t = (d) => (d == null ? null : new Date(d).getTime());
const isHeld = (lc) => (lc.holdReasons || []).length > 0;
const hasReason = (lc, r) => (lc.holdReasons || []).includes(r);
const inDecisionWindow = (lc) => lc.label === LABEL.WAITING_FOR_SEEKER_DECISION;
// Streak (FD 11): a card of a Parent Campaign; frozen while the seeker decides at the CD.
const isStreak = (lc) => lc.method === "streak";
const isFrozen = (lc) => lc.label === LABEL.FROZEN_CAMPAIGN;
const cdOf = (lc) => (lc.cd ? new Date(lc.cd) : null);
const isAppt = (lc) => lc.method === "appointment";
const apptOf = (lc) => lc.appt || {};
const cutoffOf = (lc) => (apptOf(lc).cutoff ? new Date(apptOf(lc).cutoff) : null);
const streakUnlimited = (lc) => !!(lc.validity && lc.validity.unlimited);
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
/**
 * A Streak window capped by the CD: `capped` marks a window that ends AT the CD,
 * so the campaign's CD trigger (T-35), not the card, decides what happens then.
 */
function setStreakWindow(lc, kind, start, end) {
  setDeadline(lc, kind, start, end);
  const cd = cdOf(lc);
  lc.deadline.capped = !!(cd && end && t(end) >= t(cd));
  if (lc.deadline.capped) lc.nextDeadlineAt = null;
}

/**
 * An Appointment card that is Accepted has no post-Accept window (D-49). Before
 * Choose opens it shows "Choose opens [time]"; then the cutoff, where choosing closes.
 */
function setApptAccepted(lc, now) {
  const a = apptOf(lc);
  if (t(now) < t(a.chooseOpensAt)) setDeadline(lc, "choose_opens", now, a.chooseOpensAt);
  else setDeadline(lc, "cutoff", now, a.cutoff);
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

// ------------------------------------------------------------------ failure and statements (FD 12)
const statement = (role, kind, via, now, input = {}) => ({
  role,
  kind, // "happened" | "not_happened"
  via, // the button: mark_complete, donation_didnt_happen, cant_proceed, i_have_donated
  details: input.details ? String(input.details).slice(0, 2000) : "",
  at: new Date(now),
});

/** Enter Needs Attention (T-30, T-31). The Lock and the holds stay; an Admin case opens. */
function toNeedsAttention(out, now, reason) {
  out.stage = STAGE.NEEDS_ATTENTION;
  out.label = null;
  out.needsAttentionAt = new Date(now);
  out.needsAttentionReason = reason;
  clearDeadline(out);
  return ok(bump(out), [
    { kind: "notify", event: "needs_attention", to: "both" },
    { kind: "prompt_donor_release" },
    { kind: "open_case", reason },
  ]);
}

/**
 * T-28 first failure report; T-29 the other party agrees; T-30 the other party
 * disagrees; and statements in Needs Attention (Q-FAIL-8). A statement is recorded
 * once per party and never edited.
 */
function failureOrStatement(lc, role, kind, via, now, input) {
  const out = clone(lc);
  if (lc.stage === STAGE.NEEDS_ATTENTION) {
    // One statement per party, recorded as given (G.7)
    out.statements = [...(lc.statements || [])];
    if (out.statements.some((x) => x.role === role)) return fail(409, "ACTION_DISABLED", { reason: "STATEMENT_GIVEN" });
    out.statements.push(statement(role, kind, via, now, input));
    return ok(bump(out), [{ kind: "case_statement", role }]);
  }
  const f = lc.failure;
  if (!f) {
    if (kind !== "not_happened") return fail(409, "REQUEST_CHANGED");
    // T-28: the card stays Donation Started, labelled; 24h response window replaces D-9
    out.failure = { ...statement(role, kind, via, now, input), reportedBy: role, reportedAt: new Date(now), response: null };
    out.label = LABEL.FAILURE_REPORTED;
    setDeadline(out, "fail", now, new Date(t(now) + T.FAIL_RESPONSE));
    return ok(bump(out), [{ kind: "notify", event: "failure_reported", to: role === "seeker" ? "donor" : "seeker" }]);
  }
  if (f.reportedBy === role || f.response) return fail(409, "REQUEST_CHANGED");
  out.failure = { ...f, response: statement(role, kind, via, now, input) };
  if (kind === "not_happened") {
    // T-29: agreement. The Lock ends, holds reactivate, the Unit reopens, the donor stays Eligible
    out.label = null;
    const done = finish(out, FINAL.DONATION_NOT_COMPLETED, now, "both", "agreed");
    return ok(done, [...reopenEffects(), { kind: "notify", event: "donation_not_completed", to: "both" }]);
  }
  // T-30: disagreement -> Needs Attention at once
  return toNeedsAttention(out, now, "failure_disputed");
}

/** Each party's account so far: the Needs Attention statement, else the failure report or response. */
function positions(lc) {
  const p = { seeker: null, donor: null };
  const f = lc.failure;
  if (f) {
    p[f.reportedBy] = "not_happened";
    if (f.response) p[f.response.role] = f.response.kind;
  }
  for (const s of lc.statements || []) p[s.role] = s.kind;
  return p;
}

// ------------------------------------------------------------------ Admin outcome (T-32)
const OUTCOMES = Object.freeze([FINAL.COMPLETED_ADMIN_VERIFIED, FINAL.DONATION_NOT_COMPLETED, FINAL.CLOSED_UNVERIFIED]);

/**
 * The Admin's outcome on a Needs Attention card (T-32, FD 13). `from` is the date
 * the 90 days run from: the verified donation date, else Donation Started.
 */
function adminOutcome(lc, outcome, now, { verifiedDonationDate = null } = {}) {
  if (isFinal(lc)) return fail(409, "REQUEST_CHANGED");
  if (lc.stage !== STAGE.NEEDS_ATTENTION) return fail(409, "NOT_NEEDS_ATTENTION");
  if (!OUTCOMES.includes(outcome)) return fail(400, "UNKNOWN_OUTCOME");
  const started = lc.donationStartedAt ? new Date(lc.donationStartedAt) : new Date(now);
  const out = finish(lc, outcome, now, "admin");
  if (outcome === FINAL.COMPLETED_ADMIN_VERIFIED) {
    const from = verifiedDonationDate ? new Date(verifiedDonationDate) : started;
    out.eligibleAgainAt = new Date(t(from) + T.NOT_ELIGIBLE);
    return ok(out, [
      // Not Eligible first, then the Lock ends: at no moment do they look requestable
      { kind: "eligibility_90d", from },
      { kind: "lock_end" },
      { kind: "end_donor_held_cards", status: FINAL.DONOR_DONATED_ELSEWHERE },
      { kind: "end_unit_candidates", status: FINAL.UNIT_FILLED },
      { kind: "unit_filled" },
      { kind: "notify", event: "admin_outcome_completed", to: "both" },
    ]);
  }
  if (outcome === FINAL.DONATION_NOT_COMPLETED) {
    return ok(out, [...reopenEffects(), { kind: "notify", event: "admin_outcome_not_completed", to: "both" }]);
  }
  // Closed - Unverified: the Unit reopens; the donor is presumed Not Eligible for 90 days from Donation Started
  out.eligibleAgainAt = new Date(t(started) + T.NOT_ELIGIBLE);
  return ok(out, [{ kind: "presumed_not_eligible", from: started }, ...reopenEffects(), { kind: "notify", event: "admin_outcome_unverified", to: "both" }]);
}

/**
 * An appeal decided by a different Admin changes the outcome (Q-ADM-5). The card
 * keeps one exact final status; the previous one is kept in the history.
 */
function appealChange(lc, newOutcome, now, { verifiedDonationDate = null } = {}) {
  if (!isFinal(lc) || !OUTCOMES.includes(lc.final.status) || lc.final.byKind !== "admin") return fail(409, "NOT_APPEALABLE");
  if (!OUTCOMES.includes(newOutcome)) return fail(400, "UNKNOWN_OUTCOME");
  const prev = lc.final.status;
  if (prev === newOutcome) return fail(409, "SAME_OUTCOME");
  const out = clone(lc);
  const started = lc.donationStartedAt ? new Date(lc.donationStartedAt) : new Date(now);
  out.final = { ...out.final, status: newOutcome, at: new Date(now), byKind: "admin", cause: "appeal", appealedFrom: prev };
  const effects = [];
  if (prev === FINAL.COMPLETED_ADMIN_VERIFIED) effects.push({ kind: "revert_verified_donation" });
  if (prev === FINAL.CLOSED_UNVERIFIED) effects.push({ kind: "lift_presumed_rest" });
  if (newOutcome === FINAL.COMPLETED_ADMIN_VERIFIED) {
    const from = verifiedDonationDate ? new Date(verifiedDonationDate) : started;
    out.eligibleAgainAt = new Date(t(from) + T.NOT_ELIGIBLE);
    effects.push({ kind: "eligibility_90d", from }, { kind: "unit_fill_if_open" });
  } else if (newOutcome === FINAL.CLOSED_UNVERIFIED) {
    out.eligibleAgainAt = new Date(t(started) + T.NOT_ELIGIBLE);
    effects.push({ kind: "presumed_not_eligible", from: started });
  } else {
    out.eligibleAgainAt = null;
  }
  out.reminders = {};
  effects.push({ kind: "notify", event: "appeal_changed", to: "both" });
  return ok(bump(out), effects);
}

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
      if (isAppt(lc)) {
        // Appointment Pending (FD 10.1, I.3): the T4 decision has no Unlimited; +24h is
        // not offered within 6h of the cutoff; Find More Donors on a single-unit only
        if (seeker) {
          if (win && !held) {
            if (timers.apptOpenFor(now, cutoffOf(lc))) out.push(A("extend_24h"));
            out.push(A("remove"));
            if (!apptOf(lc).multiUnit) out.push(A("find_more_donors", timers.apptOpenFor(now, cutoffOf(lc)), "APPOINTMENT_TOO_SOON"));
          } else out.push(A("cancel_request"));
        }
        if (donor) {
          if (!held) out.push(A("accept", !win, "DECISION_WINDOW"));
          out.push(A("cant_help_now"));
          if (busy) out.push(A("release"));
        }
        break;
      }
      if (isStreak(lc)) {
        // Streak Pending (K.1): no T1 choices; frozen while the campaign decision is due
        if (seeker) out.push(A("cancel_request"));
        if (donor) {
          if (!held) out.push(A("accept", !isFrozen(lc), "CAMPAIGN_FROZEN"));
          out.push(A("cant_help_now"));
          if (busy) out.push(A("release"));
        }
        break;
      }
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
      if (isAppt(lc)) {
        // Choose is open from 48h before the date until the cutoff (D-14, D-17)
        if (seeker) out.push(A("no_longer_need"));
        if (donor) {
          if (!held) {
            const nowT = t(now);
            const reason = nowT < t(apptOf(lc).chooseOpensAt) ? "CHOOSE_NOT_OPEN" : nowT >= t(cutoffOf(lc)) ? "CHOOSE_CLOSED" : null;
            out.push(A("choose", reason == null, reason));
          }
          if (!busy) out.push(A("cant_help_now"));
          if (busy) out.push(A("release"));
        }
        break;
      }
      if (isStreak(lc)) {
        // Streak: no 7-day lifetime; Choose and Keep are disabled while frozen (FD 11.5)
        if (seeker) {
          if (win && !held) out.push(A("keep", !isFrozen(lc), "CAMPAIGN_FROZEN"));
          out.push(A("no_longer_need"));
        }
        if (donor) {
          if (!held) out.push(A("choose", !win && !isFrozen(lc), isFrozen(lc) ? "CAMPAIGN_FROZEN" : "DECISION_WINDOW"));
          if (!busy) out.push(A("cant_help_now"));
          if (busy) out.push(A("release"));
        }
        break;
      }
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

    case STAGE.DONATION_STARTED: {
      const f = lc.failure;
      if (!f) {
        // FD 5.1: seeker Mark as Complete / Donation Didn't Happen; donor Can't
        // Proceed / Remind Seeker. Either failure button is a failure report (D-10).
        if (seeker) {
          out.push(A("mark_complete"));
          out.push(A("donation_didnt_happen"));
        }
        if (donor) {
          const since = t(lc.donationStartedAt);
          const last = t(lc.lastRemindSeekerAt);
          const nowT = t(now);
          let reason = null;
          if (nowT < since + T.D9_REMINDER) reason = "TOO_EARLY";
          else if (last != null && nowT < last + T.REMIND_SEEKER_GAP) reason = "RECENTLY_REMINDED";
          out.push(A("remind_seeker", reason == null, reason));
          out.push(A("cant_proceed"));
        }
      } else if (f.reportedBy !== role) {
        // The other party within the 24h response window: agree or disagree (Q-FAIL-2 to 4)
        if (seeker) {
          out.push(A("donation_didnt_happen"));
          out.push(A("mark_complete"));
        }
        if (donor) {
          out.push(A("cant_proceed"));
          out.push(A("i_have_donated"));
        }
      }
      // The reporting party has Chat only (Q-FAIL-1).
      break;
    }

    case STAGE.NEEDS_ATTENTION: {
      // Statements only (Q-FAIL-8): recorded as given, one per party, never edited.
      const given = (lc.statements || []).some((x) => x.role === role);
      if (seeker) {
        out.push(A("mark_complete", !given, "STATEMENT_GIVEN"));
        out.push(A("donation_didnt_happen", !given, "STATEMENT_GIVEN"));
      }
      if (donor) {
        out.push(A("i_have_donated", !given, "STATEMENT_GIVEN"));
        out.push(A("cant_proceed", !given, "STATEMENT_GIVEN"));
      }
      break;
    }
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
/**
 * Due triggers that only open a step or ask a question. They never take an action
 * away, so a tap made before the worker ran them is still valid.
 */
const OPENING_TRIGGERS = new Set(["choose_opens", "checkin_prompt", "checkin_second_prompt"]);

/**
 * True when a deadline of this card has been reached (at or after its exact time)
 * and its outcome is not written yet. Nothing can be done on the card until it is:
 * the deadline decides, not the moment the worker looks at the card.
 */
function deadlinePassed(lc, now) {
  if (isFinal(lc)) return false;
  const due = dueTrigger(lc, now);
  if (due) return !OPENING_TRIGGERS.has(due);
  // Streak windows that end with the campaign: the campaign writes the outcome
  const d = lc.deadline || {};
  return isStreak(lc) && !isHeld(lc) && !isCommitted(lc) && !!d.at && t(d.at) <= t(now);
}

function applyAction(lc, role, action, now, input = {}) {
  if (isFinal(lc)) return fail(409, "REQUEST_CHANGED");
  if (deadlinePassed(lc, now)) return fail(409, "REQUEST_CHANGED");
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
      if (isAppt(out)) setApptAccepted(out, now);
      else if (isStreak(out)) setStreakWindow(out, "post_accept", now, timers.streakWindowEnd(now, cdOf(out)));
      else setDeadline(out, "post_accept", now, timers.postAcceptEnd(now, out.t1ExpiresAt));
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
      if (isAppt(out)) {
        // A: T4 = tap + 24h, capped at the cutoff (Q-APT-3)
        setDeadline(out, "t4", now, timers.t4End(now, cutoffOf(out)));
        return ok(bump(out), [{ kind: "notify", event: "back_to_pending", to: "donor", push: true }]);
      }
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
      if (isStreak(out)) setStreakWindow(out, "post_accept", now, timers.streakWindowEnd(now, cdOf(out)));
      else setDeadline(out, "post_accept", now, timers.afterKeepEnd(now, out.t1ExpiresAt));
      return ok(bump(out), [{ kind: "notify", event: "kept", to: "donor" }]);
    case "choose": // T-14
      out.stage = STAGE.SEEKER_SELECTED;
      out.selectedAt = nowD;
      setDeadline(out, "t2", now, isAppt(out) ? timers.apptT2End(now, cutoffOf(out)) : timers.t2End(now));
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
      // Appointment T3: the end of the appointment date (D-6)
      if (isAppt(out)) setDeadline(out, "t3", now, apptOf(out).dateEnd);
      else if (isStreak(out)) setDeadline(out, "t3", now, timers.streakT3End(now, cdOf(out), streakUnlimited(out)));
      else setDeadline(out, "t3", now, timers.t3End(now, out.t1ExpiresAt, out.validity && out.validity.unlimited));
      return ok(bump(out), [{ kind: "reveal_contact" }, { kind: "notify", event: "arrangement_confirmed", to: "both" }]);
    case "cancel_selection": // T-21: back to Accepted with a fresh window (D-52)
      out.stage = STAGE.ACCEPTED;
      out.selectedAt = null;
      if (isAppt(out)) setApptAccepted(out, now); // A: back to the Choose window up to the cutoff (DR-4)
      else if (isStreak(out)) setStreakWindow(out, "post_accept", now, timers.streakWindowEnd(now, cdOf(out)));
      else setDeadline(out, "post_accept", now, timers.afterCancelSelectionEnd(now, out.t1ExpiresAt));
      return ok(bump(out), [{ kind: "lock_end" }, { kind: "reactivate_holds" }, { kind: "notify", event: "selection_cancelled", to: "seeker", inAppOnly: true }]);
    case "cant_proceed": // donor: T-22 before Donation Started; a failure report after it
      if (lc.stage === STAGE.DONATION_STARTED || lc.stage === STAGE.NEEDS_ATTENTION) return failureOrStatement(lc, role, "not_happened", action, now, input);
    // falls through: before Donation Started, one action with two labels (D-36)
    case "cancel_arrangement": // T-22 (seeker)
      return ok(finish(lc, FINAL.ARRANGEMENT_CANCELLED, now, role, action), [...reopenEffects(), notifyOther]);
    case "donation_didnt_happen": // seeker failure report / agreement / statement
      return failureOrStatement(lc, role, "not_happened", action, now, input);
    case "i_have_donated": // donor disagreement / statement
      return failureOrStatement(lc, role, "happened", action, now, input);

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
    case "mark_complete": // T-27; after a donor's failure report or in Needs Attention it is a statement only (Q-FAIL-3)
      if (lc.failure || lc.stage === STAGE.NEEDS_ATTENTION) return failureOrStatement(lc, role, "happened", action, now, input);
      return ok(finish(lc, FINAL.COMPLETED_SEEKER_CONFIRMED, now, "seeker"), [
        { kind: "eligibility_90d", from: nowD }, // before the Lock ends, see adminOutcome
        { kind: "lock_end" },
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
  if (isFinal(lc)) return null;
  const nowT = t(now);
  if (isAppt(lc)) {
    // FD 10.2: a card held at the cutoff stays held; still held when the date ends
    // (24:00 PKT) it ends as Appointment Date Passed (T-34)
    if (isHeld(lc)) return nowT >= t(apptOf(lc).dateEnd) ? "appt_date_passed" : null;
    // Pending or Accepted and not held at the cutoff: Appointment Window Closed (T-33)
    if ([STAGE.PENDING, STAGE.ACCEPTED].includes(lc.stage) && nowT >= t(cutoffOf(lc))) return "appt_cutoff";
  }
  if (isHeld(lc)) return null;
  const d = lc.deadline || {};
  // Streak: the CD and the campaign decision are run by the campaign (T-35 to T-37)
  if (isStreak(lc) && (d.capped || d.kind === "cd" || d.kind === "campaign_decision" || isFrozen(lc))) return null;
  if (d.at && t(d.at) <= nowT) {
    if (d.kind === "t1") return "t1_lapse";
    if (d.kind === "t4") return "t4_lapse";
    if (d.kind === "choose_opens") return "choose_opens";
    if (d.kind === "pending_decision") return "pending_decision_lapse";
    if (d.kind === "post_accept") return "post_accept_lapse";
    if (d.kind === "a2") return "a2_lapse";
    if (d.kind === "t2") return "t2_lapse";
    if (d.kind === "t3") return "t3_lapse";
    if (d.kind === "d9") return "d9_lapse";
    if (d.kind === "fail") return "fail_lapse";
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
    case "t4_lapse": // T-05 (A): 12h decision, capped at the cutoff (DR-10)
      out.label = LABEL.WAITING_FOR_SEEKER_DECISION;
      setDeadline(out, "pending_decision", now, timers.apptDecisionEnd(now, cutoffOf(out)));
      return ok(bump(out), [{ kind: "notify", event: "appt_pending_decision", to: "seeker" }]);
    case "choose_opens": // A: the Choose window opens; the countdown now runs to the cutoff
      setDeadline(out, "cutoff", now, apptOf(out).cutoff);
      return ok(bump(out), []);
    case "appt_cutoff": // T-33
      return ok(finish(lc, FINAL.APPOINTMENT_WINDOW_CLOSED, now, "system", trigger), [{ kind: "notify", event: "appointment_window_closed", to: "both" }]);
    case "appt_date_passed": // T-34 (held at the date end)
      return ok(finish(lc, FINAL.APPOINTMENT_DATE_PASSED, now, "system", trigger), [{ kind: "notify", event: "appointment_date_passed", to: "both" }]);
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
      if (isStreak(out)) setStreakWindow(out, "a2", now, timers.streakA2End(now, cdOf(out)));
      else setDeadline(out, "a2", now, new Date(t(now) + T.DECISION_WINDOW));
      return ok(bump(out), [{ kind: "notify", event: "a2_opened", to: "seeker" }]);
    case "t2_lapse": // T-23
      return ok(finish(lc, FINAL.CONFIRMATION_TIME_ENDED, now, "system"), [...reopenEffects(), { kind: "notify", event: "confirmation_time_ended", to: "both" }]);
    case "t3_lapse": // T-26
      return ok(finish(lc, FINAL.DONATION_NOT_STARTED, now, "system"), [...reopenEffects(), { kind: "notify", event: "donation_not_started", to: "both" }]);
    case "d9_lapse": // T-31: 72h with no report and no Mark as Complete
      return toNeedsAttention(out, now, "no_outcome_72h");
    case "fail_lapse": // T-30: no response to a failure report within 24h (Q-FAIL-5)
      return toNeedsAttention(out, now, "failure_unanswered");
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
  // Appointment: the cutoff and the date end never pause (I.4); wake at the date end
  if (isAppt(out)) out.nextDeadlineAt = new Date(apptOf(out).dateEnd);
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
  // Appointment after the cutoff: no reactivation; the card ends as Window Closed (T-34, D-35)
  if (isAppt(out) && t(now) >= t(cutoffOf(out))) {
    return ok(finish(out, FINAL.APPOINTMENT_WINDOW_CLOSED, now, "system", "hold_cleared_after_cutoff"), [{ kind: "notify", event: "appointment_window_closed", to: "both" }]);
  }
  // The Unlimited check-in counts non-Hold time only (Q-SIM-7): the clock, and a question
  // already asked, move on by the time the card was held.
  const heldFor = out.heldAt ? Math.max(0, t(now) - t(out.heldAt)) : 0;
  const later = (d) => (d ? new Date(t(d) + heldFor) : null);
  if (out.checkIn) out.checkIn = { ...out.checkIn, nextAt: later(out.checkIn.nextAt), promptedAt: later(out.checkIn.promptedAt) };
  out.heldAt = null;
  out.lifetimeSince = new Date(now);
  const d = out.deadline || {};
  const kind = d.kind;
  if (isAppt(out)) {
    // Remaining time, at least 12h, never past the cutoff; decision windows a fresh 12h (D-40)
    const cutoff = cutoffOf(out);
    if (kind === "t4") setDeadline(out, kind, now, timers.apptResumeEnd(now, d.pausedRemainingMs, cutoff));
    else if (kind === "pending_decision") setDeadline(out, kind, now, timers.apptDecisionEnd(now, cutoff));
    else setApptAccepted(out, now);
  } else if (isStreak(out)) {
    // Streak: remaining time, at least 12h, never past the CD (D-50); Pending waits for the CD
    if (kind === "post_accept") setStreakWindow(out, kind, now, timers.streakResumeEnd(now, d.pausedRemainingMs, cdOf(out)));
    else if (kind === "a2") setStreakWindow(out, kind, now, timers.streakA2End(now, cdOf(out)));
    else setPendingCd(out);
  } else if (kind === "t1" || kind === "post_accept") {
    setDeadline(out, kind, now, timers.resumeEnd(now, d.pausedRemainingMs));
  } else if (kind === "pending_decision" || kind === "a2") {
    // A fresh 12h; the A2 reminder count restarts (Q-SIM-8, D-53 A2-4, D-54)
    setDeadline(out, kind, now, new Date(t(now) + T.DECISION_WINDOW));
  } else {
    // Unlimited Pending: no countdown; the check-in clock continues.
    const c = out.checkIn || {};
    out.nextDeadlineAt = c.promptedAt ? new Date(t(c.promptedAt) + T.CHECKIN_ANSWER) : c.nextAt || null;
  }
  return ok(bump(out), [{ kind: "notify", event: "active_again", to: "both" }]);
}

/** T-13, T-41: system endings of a card that is not committed. */
function endBySystem(lc, status, now, to = "both") {
  if (isFinal(lc)) return fail(409, "REQUEST_CHANGED");
  if (isCommitted(lc)) return fail(409, "COMMITTED");
  const allowedStatuses = [FINAL.UNIT_FILLED, FINAL.DONOR_DONATED_ELSEWHERE, FINAL.ACCOUNT_CLOSED, FINAL.CAMPAIGN_ENDED];
  if (!allowedStatuses.includes(status)) return fail(400, "UNKNOWN_ENDING");
  return ok(finish(lc, status, now, "system"), [{ kind: "notify", event: status, to }]);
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

// ------------------------------------------------------------------ Appointment (FD 10)
/** The `lc` of a new Appointment card (T-01, A): Pending with T4 = 24h, capped at the cutoff. */
function newAppointmentCard({ parentRequestId, unitId, appt, multiUnit = false, now }) {
  const lc = {
    method: "appointment",
    parentRequestId,
    unitId,
    appt: { date: appt.date, cutoff: new Date(appt.cutoff), chooseOpensAt: new Date(appt.chooseOpensAt), dateEnd: new Date(appt.dateEnd), multiUnit: !!multiUnit },
    stage: STAGE.PENDING,
    label: null,
    holdReasons: [],
    heldAt: null,
    validity: { hours: null, unlimited: false },
    t1ExpiresAt: null,
    lifetimeMs: 0,
    lifetimeSince: new Date(now),
    acceptedAt: null,
    selectedAt: null,
    confirmedAt: null,
    donationStartedAt: null,
    needsAttentionAt: null,
    t3Extensions: 0,
    lastRemindSeekerAt: null,
    checkIn: { nextAt: null, promptedAt: null, prompts: 0 },
    final: { status: null, at: null, byKind: null, cause: null, byUserId: null },
    version: 0,
  };
  setDeadline(lc, "t4", now, timers.t4End(now, appt.cutoff));
  return lc;
}

/**
 * Q-APT-8: the date changes before any Accept. Every open card is still Pending:
 * it takes the new times, and a running T4 or decision window is recalculated from
 * its start and capped at the new cutoff. A held card keeps its paused time.
 */
function rescheduleAppointment(lc, now, appt) {
  if (!isAppt(lc) || isFinal(lc)) return ok(lc, []);
  if (lc.stage !== STAGE.PENDING || lc.acceptedAt) return fail(409, "APPOINTMENT_ACCEPTED");
  const out = clone(lc);
  out.appt = { ...out.appt, date: appt.date, cutoff: new Date(appt.cutoff), chooseOpensAt: new Date(appt.chooseOpensAt), dateEnd: new Date(appt.dateEnd) };
  const d = lc.deadline || {};
  if (isHeld(lc)) {
    out.nextDeadlineAt = new Date(appt.dateEnd);
  } else if (d.kind === "pending_decision") {
    setDeadline(out, d.kind, d.startedAt || now, timers.apptDecisionEnd(d.startedAt || now, appt.cutoff));
  } else {
    setDeadline(out, "t4", d.startedAt || now, timers.t4End(d.startedAt || now, appt.cutoff));
  }
  return ok(bump(out), [{ kind: "notify", event: "appointment_date_changed", to: "donor", vars: { date: appt.date } }]);
}

// ------------------------------------------------------------------ Streak (FD 11)
/** A Streak Pending card has no countdown of its own; it shows the CD (none if Unlimited). */
function setPendingCd(lc) {
  const cd = cdOf(lc);
  if (cd) {
    setDeadline(lc, "cd", null, cd);
    lc.nextDeadlineAt = null; // the campaign runs the CD
  } else {
    setDeadline(lc, null, null, null);
  }
}

/** The `lc` of a new Streak card for one Unit (T-01, K): Pending under the shared CD. */
function newStreakCard({ parentRequestId, unitId, cd, unlimited = false, now }) {
  const lc = {
    method: "streak",
    parentRequestId,
    unitId,
    cd: unlimited ? null : cd ? new Date(cd) : null,
    stage: STAGE.PENDING,
    label: null,
    holdReasons: [],
    heldAt: null,
    validity: { hours: null, unlimited: !!unlimited },
    t1ExpiresAt: null,
    lifetimeMs: 0,
    lifetimeSince: new Date(now),
    acceptedAt: null,
    selectedAt: null,
    confirmedAt: null,
    donationStartedAt: null,
    needsAttentionAt: null,
    t3Extensions: 0,
    lastRemindSeekerAt: null,
    checkIn: { nextAt: null, promptedAt: null, prompts: 0 },
    final: { status: null, at: null, byKind: null, cause: null, byUserId: null },
    version: 0,
  };
  setPendingCd(lc);
  return lc;
}

/**
 * T-35: the CD is reached while the seeker decides. Pending, Accepted and A2 cards
 * that are not held are frozen ("Frozen: campaign decision pending"); committed
 * and held cards are not touched.
 */
function freezeForDecision(lc, now, decisionDueAt) {
  if (!isStreak(lc) || isFinal(lc) || isCommitted(lc) || isHeld(lc) || isFrozen(lc)) return ok(lc, []);
  if (![STAGE.PENDING, STAGE.ACCEPTED].includes(lc.stage)) return ok(lc, []);
  const out = clone(lc);
  out.frozenFrom = { kind: (lc.deadline && lc.deadline.kind) || null, at: lc.deadline && lc.deadline.at ? new Date(lc.deadline.at) : null };
  out.label = LABEL.FROZEN_CAMPAIGN;
  setDeadline(out, "campaign_decision", null, decisionDueAt);
  out.nextDeadlineAt = null;
  return ok(bump(out), []);
}

/**
 * T-36: the campaign is extended or made Unlimited. Every open card takes the new
 * CD. Frozen cards resume: Pending waits for the new CD; Accepted and A2 get a
 * fresh window min(E + 24h, new CD) (D-51). A window that was capped at the old CD
 * is recalculated as min(A + 24h, new CD) (Q-STK-9). Held cards keep their paused
 * time; committed cards keep their running T2/T3 (Q-STK-6 b, c).
 */
function renewForCampaign(lc, now, { cd = null, unlimited = false } = {}) {
  if (!isStreak(lc) || isFinal(lc)) return ok(lc, []);
  const out = clone(lc);
  out.cd = unlimited ? null : cd ? new Date(cd) : null;
  out.validity = { ...(out.validity || {}), unlimited: !!unlimited };
  if (isCommitted(lc) || isHeld(lc)) return ok(bump(out), []);
  const renewed = [{ kind: "notify", event: "card_renewed", to: "donor" }];
  if (isFrozen(lc)) {
    out.label = null;
    out.frozenFrom = null;
    if (lc.stage === STAGE.PENDING) {
      setPendingCd(out);
      return ok(bump(out), renewed);
    }
    setStreakWindow(out, "post_accept", now, timers.streakWindowEnd(now, cdOf(out)));
    return ok(bump(out), renewed);
  }
  if (lc.stage === STAGE.PENDING) {
    setPendingCd(out);
    return ok(bump(out), []);
  }
  const d = lc.deadline || {};
  if (d.capped && d.kind === "post_accept") {
    setStreakWindow(out, "post_accept", d.startedAt || lc.acceptedAt || now, timers.streakWindowEnd(d.startedAt || lc.acceptedAt || now, cdOf(out)));
    return ok(bump(out), renewed);
  }
  if (d.capped && d.kind === "a2") {
    setStreakWindow(out, "a2", d.startedAt || now, timers.streakA2End(d.startedAt || now, cdOf(out)));
    return ok(bump(out), renewed);
  }
  return ok(bump(out), []);
}

/** T-38: the campaign ended; an open card that is not committed ends as Campaign Ended. */
function endForCampaign(lc, now) {
  if (!isStreak(lc) || isFinal(lc) || isCommitted(lc)) return ok(lc, []);
  return ok(finish(lc, FINAL.CAMPAIGN_ENDED, now, "system"), [{ kind: "notify", event: "campaign_ended", to: "donor" }]);
}

/** T-40: Adjust Units removed this card's Unit: Pending -> Cancelled by Seeker, Accepted -> Ended by Seeker. */
function removeForAdjust(lc, now) {
  if (!isStreak(lc) || isFinal(lc)) return ok(lc, []);
  if (isCommitted(lc)) return fail(409, "UNIT_COMMITTED");
  if (lc.stage === STAGE.PENDING) return ok(finish(lc, FINAL.CANCELLED_BY_SEEKER, now, "seeker", "adjust_units"), [{ kind: "notify", event: "cancelled_by_seeker", to: "donor" }]);
  return ok(finish(lc, FINAL.ENDED_BY_SEEKER, now, "seeker", "adjust_units"), [{ kind: "notify", event: "ended_by_seeker", to: "donor" }]);
}

module.exports = {
  isStreak,
  isAppt,
  newAppointmentCard,
  rescheduleAppointment,
  isFrozen,
  newStreakCard,
  freezeForDecision,
  renewForCampaign,
  endForCampaign,
  removeForAdjust,
  COMMITTED_STAGES,
  isHeld,
  isFinal,
  isCommitted,
  inDecisionWindow,
  allowedActions,
  chatState,
  applyAction,
  dueTrigger,
  deadlinePassed,
  OPENING_TRIGGERS,
  applyTrigger,
  addHold,
  clearHold,
  endBySystem,
  newSimpleCard,
  adminOutcome,
  appealChange,
  positions,
  OUTCOMES,
};
