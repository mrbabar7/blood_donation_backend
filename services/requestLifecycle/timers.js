// Timer formulas of the new Request Lifecycle, Simple method (FD 6.1, 6.4, 7).
// Pure functions of server-recorded times (D-47, D-52, D-53). No I/O.
// Every result is a Date; `null` means "no expiry" (Unlimited).
const H = 60 * 60 * 1000;
const DAY = 24 * H;

const T = Object.freeze({
  DECISION_WINDOW: 12 * H, // Pending-expiry window and A2 (D-44, D-53)
  EXTEND: 24 * H, // +24h choice (Q-SIM-3) and Extend Start Time (Q-T3X-1)
  MIN_RESUME: 12 * H, // reactivation keeps at least 12h (D-11 (1))
  T2: 12 * H, // arrangement confirmation (D-4)
  T3_MIN: 24 * H, // T3 is at least Confirm + 24h (D-6)
  T3_UNLIMITED: 48 * H, // Unlimited: Confirm + 48h (D-20)
  T3_MAX_EXTENSIONS: 2, // Q-T3X-2
  D9_REMINDER: 24 * H, // D-9 reminder and Remind Seeker from 24h
  D9_NEEDS_ATTENTION: 72 * H, // D-9
  REMIND_SEEKER_GAP: 12 * H, // REM-RS
  LIFETIME: 7 * DAY, // 7-day non-Hold lifetime (D-53 A2-5, A2-7; Q-SIM-5)
  CHECKIN_EVERY: 72 * H, // Unlimited check-in (Q-SIM-7)
  CHECKIN_ANSWER: 24 * H, // second prompt after 24h, Expired after another 24h
  A2_REMINDER: 6 * H, // D-54
  T2_REMINDER_BEFORE: 3 * H, // REM-T2
  T3_REMINDER_BEFORE: 6 * H, // REM-T3
  REJECTION_BLOCK: 24 * H, // D-21
  FAIL_RESPONSE: 24 * H, // failure response window, replaces D-9 (Q-FAIL-4, Q-FAIL-6)
  FAIL_REMINDER: 12 * H, // REM-FAIL at 12h, to the other party
  APPEAL_WINDOW: 7 * DAY, // Q-ADM-5
  RESTRICTION: 7 * DAY, // non-cooperation, from case closure (Q-ADM-4)
  NOT_ELIGIBLE: 90 * DAY, // D-24
  // Streak (FD 6.1-6.3, 11)
  CAMPAIGN_DECISION: 12 * H, // decision window at the CD (Q-STK-7)
  REPLACEMENT_OFFER: 12 * H, // guided replacement offer (C2 p.39, Q-STK-16 a)
  ADJUST_MIN_BEFORE_CD: 12 * H, // adding Units needs 12h before the CD (Q-STK-14)
  CAMPAIGN_DEFAULT: 24 * H, // no Date chosen: CD = creation + 24h (C2 p.20)
  // Appointment (FD 10)
  T4: 24 * H, // Pending deadline, never past the cutoff (D-17, D-40)
  APPT_MIN_BEFORE_CUTOFF: 6 * H, // create, add or find a donor, and +24h need more than 6h (D-17, Q-APT-3)
  CHOOSE_OPENS_BEFORE: 48 * H, // Choose opens 48h before the date (D-14)
});

const ms = (d) => (d == null ? null : new Date(d).getTime());
const at = (t) => (t == null ? null : new Date(t));
const minT = (a, b) => (a == null ? b : b == null ? a : Math.min(a, b));

/** T1: validity expiry, chosen at send. Unlimited -> null. */
function t1Expiry(sentAt, validity = {}) {
  if (validity.unlimited) return null;
  const hours = validity.hours || 24;
  return at(ms(sentAt) + hours * H);
}

/**
 * Post-Accept window (D-47): max(A + 12h, min(A + 24h, T1)).
 * With no T1 (Unlimited) this is A + 24h (DR-8).
 */
function postAcceptEnd(acceptedAt, t1ExpiresAt) {
  const a = ms(acceptedAt);
  const t1 = ms(t1ExpiresAt); // null = no expiry
  return at(Math.max(a + 12 * H, minT(a + 24 * H, t1)));
}

/**
 * After Keep This Donor (D-53): min(K + 24h, max(T1, K + 12h)).
 * With no T1 (Unlimited) the inner max is unbounded, so the window is K + 24h.
 */
function afterKeepEnd(keptAt, t1ExpiresAt) {
  const k = ms(keptAt);
  const t1 = ms(t1ExpiresAt);
  const inner = t1 == null ? null : Math.max(t1, k + 12 * H);
  return at(minT(k + 24 * H, inner));
}

/**
 * After Cancel Selection (D-52): a fresh post-Accept window recalculated from the
 * cancel time, i.e. the D-47 formula with the cancel time in place of Accept.
 */
function afterCancelSelectionEnd(cancelledAt, t1ExpiresAt) {
  return postAcceptEnd(cancelledAt, t1ExpiresAt);
}

/** T2: 12h from Seeker Selected (D-4). */
const t2End = (selectedAt) => at(ms(selectedAt) + T.T2);

/**
 * T3 (D-6, D-20): Simple = end of validity (T1), at least Confirm + 24h.
 * Unlimited = Confirm + 48h.
 */
function t3End(confirmedAt, t1ExpiresAt, unlimited) {
  const c = ms(confirmedAt);
  if (unlimited || t1ExpiresAt == null) return at(c + T.T3_UNLIMITED);
  return at(Math.max(ms(t1ExpiresAt), c + T.T3_MIN));
}

/** Extend Start Time: the deadline is replaced by the current deadline + 24h (Q-T3X-1). */
const t3Extended = (currentDeadline) => at(ms(currentDeadline) + T.EXTEND);

/** Reactivation of a held card (D-11 (1)): remaining time, but at least 12h. */
const resumeEnd = (now, remainingMs) => at(ms(now) + Math.max(remainingMs || 0, T.MIN_RESUME));

/** Non-Hold lifetime so far (7-day rule; holds since creation do not count, Q-SIM-11). */
function activeLifetimeMs(lc, now) {
  const base = lc.lifetimeMs || 0;
  const held = (lc.holdReasons || []).length > 0;
  if (held || !lc.lifetimeSince) return base;
  return base + Math.max(0, ms(now) - ms(lc.lifetimeSince));
}
const lifetimeExhausted = (lc, now) => activeLifetimeMs(lc, now) >= T.LIFETIME;

/**
 * Reminder instants for the card's running deadline (FD 6.4). Each entry is sent
 * once per deadline value: its `key` includes the deadline's time.
 */
function remindersFor(lc) {
  // Eligible again (Q-NOT-21): on the completed card, when the 90 days end, donor only.
  if (lc.final && lc.final.status) {
    if (!lc.eligibleAgainAt) return [];
    return [{ key: `eligible_again:${ms(lc.eligibleAgainAt)}`, at: at(lc.eligibleAgainAt), to: ["donor"] }];
  }
  const d = lc.deadline || {};
  if (!d.kind || !d.at || d.pausedRemainingMs != null) return [];
  const start = ms(d.startedAt);
  const end = ms(d.at);
  const key = (name) => `${name}:${end}`;
  switch (d.kind) {
    case "post_accept": // REM-A1: midpoint of the actual window, to the donor
      return start == null ? [] : [{ key: key("rem_a1"), at: at(start + (end - start) / 2), to: ["donor"] }];
    case "a2": // D-54: after 6 active hours, to the seeker
      return start == null ? [] : [{ key: key("rem_a2"), at: at(start + T.A2_REMINDER), to: ["seeker"] }];
    case "t2": {
      // REM-T2: 3h before; if the window is 3h or shorter, at its midpoint
      if (start == null) return [];
      const len = end - start;
      const when = len <= T.T2_REMINDER_BEFORE ? start + len / 2 : end - T.T2_REMINDER_BEFORE;
      return [{ key: key("rem_t2"), at: at(when), to: ["seeker"] }];
    }
    case "t3": // REM-T3: 6h before, both parties; re-armed per deadline if more than 6h remain
      if (start != null && end - start <= T.T3_REMINDER_BEFORE) return [];
      return [{ key: key("rem_t3"), at: at(end - T.T3_REMINDER_BEFORE), to: ["donor", "seeker"] }];
    case "fail": {
      // REM-FAIL: 12h into the response window, to the party who has not answered
      if (start == null) return [];
      const other = lc.failure && lc.failure.reportedBy === "seeker" ? "donor" : "seeker";
      return [{ key: key("rem_fail"), at: at(start + T.FAIL_REMINDER), to: [other] }];
    }
    case "d9": // D-9: 24h after Donation Started, to the seeker
      return start == null ? [] : [{ key: key("rem_d9"), at: at(start + T.D9_REMINDER), to: ["seeker"] }];
    default:
      return [];
  }
}

/**
 * When the worker must send this card's next reminder: the earliest one not yet
 * sent (lc.reminders holds the keys already sent). Null when none is pending.
 * A reminder whose deadline has already passed is not sent.
 */
function nextReminderAt(lc) {
  const sent = lc.reminders || {};
  const end = lc.deadline && lc.deadline.at ? ms(lc.deadline.at) : null;
  let best = null;
  for (const r of remindersFor(lc)) {
    if (sent[r.key]) continue;
    const t = ms(r.at);
    if (end != null && !(lc.final && lc.final.status) && t >= end) continue;
    if (best == null || t < best) best = t;
  }
  return best == null ? null : at(best);
}

// ------------------------------------------------------------------ Streak
const PKT_OFFSET = 5 * H;

/**
 * The Campaign Deadline for a chosen Date (Q-STK-15): the end of that date in PKT
 * (24:00). No Date: creation + 24h. Returns null when the Date ends less than 24h
 * after creation (not allowed) or is not a YYYY-MM-DD date.
 */
function campaignDeadline(createdAt, dateKey) {
  const c = ms(createdAt);
  if (!dateKey) return at(c + T.CAMPAIGN_DEFAULT);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey))) return null;
  const startUtc = Date.parse(`${dateKey}T00:00:00Z`);
  if (Number.isNaN(startUtc)) return null;
  const end = startUtc + DAY - PKT_OFFSET; // 24:00 PKT of that date
  return end - c >= T.CAMPAIGN_DEFAULT ? at(end) : null;
}

/** Streak post-Accept window (D-50, DR-8): min(A + 24h, CD); Unlimited (no CD): A + 24h. */
const streakWindowEnd = (fromAt, cd) => at(minT(ms(fromAt) + 24 * H, ms(cd)));

/** Streak A2 window: 12h, capped at the CD (FD 11.5). */
const streakA2End = (fromAt, cd) => at(minT(ms(fromAt) + T.DECISION_WINDOW, ms(cd)));

/** Streak T3 (DR-11): the later of the CD and Confirm + 24h; Unlimited campaign: Confirm + 48h. */
function streakT3End(confirmedAt, cd, unlimited) {
  const c = ms(confirmedAt);
  if (unlimited || cd == null) return at(c + T.T3_UNLIMITED);
  return at(Math.max(ms(cd), c + T.T3_MIN));
}

/** Resuming a held Streak card (D-11 (1), D-50): at least 12h, never past the CD. */
const streakResumeEnd = (now, remainingMs, cd) => at(minT(ms(now) + Math.max(remainingMs || 0, T.MIN_RESUME), ms(cd)));

/** Early extension (Q-STK-8): new CD = the later of (CD, tap) + days, at 24:00 PKT granularity kept as is. */
const extendedDeadline = (cd, tapAt, days) => at(Math.max(ms(cd) || 0, ms(tapAt)) + days * DAY);

// ------------------------------------------------------------------ Appointment (FD 10)
/**
 * The fixed times of an appointment date (PKT, Q-APT-4): the cutoff is 00:00 PKT at
 * the start of the date, Choose opens 48h before it, and the date ends 24h after it.
 * Null when the key is not a YYYY-MM-DD date.
 */
function appointmentTimes(dateKey) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ""))) return null;
  const startUtc = Date.parse(`${dateKey}T00:00:00Z`);
  if (Number.isNaN(startUtc)) return null;
  const cutoff = startUtc - PKT_OFFSET;
  return { date: String(dateKey), cutoff: at(cutoff), chooseOpensAt: at(cutoff - T.CHOOSE_OPENS_BEFORE), dateEnd: at(cutoff + DAY) };
}
/** More than 6h to the cutoff: create, Add / Find Another Donor and +24h are allowed (D-17, Q-APT-3). */
const apptOpenFor = (now, cutoff) => ms(cutoff) - ms(now) > T.APPT_MIN_BEFORE_CUTOFF;
/** T4: 24h, never past the cutoff (D-17, D-40); +24h from the tap, also capped. */
const t4End = (fromAt, cutoff) => at(minT(ms(fromAt) + T.T4, ms(cutoff)));
/** The T4 lapse decision window: 12h, capped at the cutoff (DR-10). */
const apptDecisionEnd = (fromAt, cutoff) => at(minT(ms(fromAt) + T.DECISION_WINDOW, ms(cutoff)));
/** T2: 12h, capped at the cutoff (D-39). */
const apptT2End = (selectedAt, cutoff) => at(minT(ms(selectedAt) + T.T2, ms(cutoff)));
/** Resuming a held Appointment card: at least 12h, never past the cutoff (D-40). */
const apptResumeEnd = (now, remainingMs, cutoff) => at(minT(ms(now) + Math.max(remainingMs || 0, T.MIN_RESUME), ms(cutoff)));

module.exports = {
  T,
  appointmentTimes,
  apptOpenFor,
  t4End,
  apptDecisionEnd,
  apptT2End,
  apptResumeEnd,
  campaignDeadline,
  streakWindowEnd,
  streakA2End,
  streakT3End,
  streakResumeEnd,
  extendedDeadline,
  nextReminderAt,
  H,
  t1Expiry,
  postAcceptEnd,
  afterKeepEnd,
  afterCancelSelectionEnd,
  t2End,
  t3End,
  t3Extended,
  resumeEnd,
  activeLifetimeMs,
  lifetimeExhausted,
  remindersFor,
};
