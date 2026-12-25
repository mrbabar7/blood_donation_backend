// Phase 1, Step 2: state machine and timers of the new Request Lifecycle (Simple).
// Pure functions with a fake clock: no database, no I/O.
const test = require("node:test");
const assert = require("node:assert/strict");

const timers = require("../services/requestLifecycle/timers");
const sm = require("../services/requestLifecycle/stateMachine");
const { STAGE, FINAL, HOLD, LABEL } = require("../services/requestLifecycle/statuses");

const { H, T } = timers;
const T0 = Date.UTC(2026, 0, 5, 4, 0, 0); // 09:00 PKT
const at = (hours) => new Date(T0 + hours * H);
const iso = (d) => (d == null ? null : new Date(d).toISOString());

const newCard = (validity = { hours: 24 }, now = at(0)) => sm.newSimpleCard({ parentRequestId: "r1", unitId: "u1", validity, now });

function act(lc, role, action, now, input) {
  const r = sm.applyAction(lc, role, action, now, input);
  assert.equal(r.ok, true, `${role}:${action} failed: ${r.code} ${r.reason || ""}`);
  return r;
}
function trig(lc, trigger, now) {
  const r = sm.applyTrigger(lc, trigger, now);
  assert.equal(r.ok, true, `${trigger} failed: ${r.code}`);
  return r;
}
const kinds = (effects) => effects.map((e) => e.kind);
const names = (list) => list.map((a) => a.action);

// Card in each live stage, from the real transitions.
function accepted(validity) {
  return act(newCard(validity), "donor", "accept", at(1)).lc;
}
function selected(validity) {
  return act(accepted(validity), "donor", "choose", at(2)).lc;
}
function confirmed(validity) {
  return act(selected(validity), "seeker", "confirm_arrangement", at(3)).lc;
}
function started(validity) {
  return act(confirmed(validity), "donor", "donation_started", at(4)).lc;
}

// ------------------------------------------------------------------ timers
test("T1: validity hours from send; Unlimited has no T1", () => {
  assert.equal(iso(timers.t1Expiry(at(0), { hours: 24 })), iso(at(24)));
  assert.equal(iso(timers.t1Expiry(at(0), { hours: 72 })), iso(at(72)));
  assert.equal(iso(timers.t1Expiry(at(0), {})), iso(at(24)));
  assert.equal(timers.t1Expiry(at(0), { unlimited: true }), null);
});

test("post-Accept window: max(A+12h, min(A+24h, T1)) (D-47)", () => {
  // T1 far away: A+24h
  assert.equal(iso(timers.postAcceptEnd(at(0), at(100))), iso(at(24)));
  // T1 between A+12h and A+24h: T1
  assert.equal(iso(timers.postAcceptEnd(at(0), at(18))), iso(at(18)));
  // T1 sooner than A+12h, or already passed: at least A+12h
  assert.equal(iso(timers.postAcceptEnd(at(0), at(5))), iso(at(12)));
  assert.equal(iso(timers.postAcceptEnd(at(10), at(5))), iso(at(22)));
  // boundaries
  assert.equal(iso(timers.postAcceptEnd(at(0), at(12))), iso(at(12)));
  assert.equal(iso(timers.postAcceptEnd(at(0), at(24))), iso(at(24)));
  // Unlimited: A+24h
  assert.equal(iso(timers.postAcceptEnd(at(0), null)), iso(at(24)));
});

test("after Keep: min(K+24h, max(T1, K+12h)) (D-53)", () => {
  assert.equal(iso(timers.afterKeepEnd(at(0), at(100))), iso(at(24)));
  assert.equal(iso(timers.afterKeepEnd(at(0), at(20))), iso(at(20)));
  assert.equal(iso(timers.afterKeepEnd(at(0), at(-5))), iso(at(12)));
  assert.equal(iso(timers.afterKeepEnd(at(0), at(12))), iso(at(12)));
  assert.equal(iso(timers.afterKeepEnd(at(0), null)), iso(at(24)));
});

test("after Cancel Selection: D-47 formula from the cancel time (D-52)", () => {
  assert.equal(iso(timers.afterCancelSelectionEnd(at(30), at(24))), iso(at(42)));
  assert.equal(iso(timers.afterCancelSelectionEnd(at(0), at(100))), iso(at(24)));
});

test("T2 is 12h; T3 Simple = max(T1, C+24h), Unlimited C+48h; Extend = deadline+24h", () => {
  assert.equal(iso(timers.t2End(at(5))), iso(at(17)));
  assert.equal(iso(timers.t3End(at(0), at(72), false)), iso(at(72)));
  assert.equal(iso(timers.t3End(at(0), at(10), false)), iso(at(24)));
  assert.equal(iso(timers.t3End(at(0), at(24), false)), iso(at(24)));
  assert.equal(iso(timers.t3End(at(0), null, true)), iso(at(48)));
  assert.equal(iso(timers.t3End(at(0), at(72), true)), iso(at(48)));
  assert.equal(iso(timers.t3Extended(at(24))), iso(at(48)));
});

test("resume after hold keeps at least 12h", () => {
  assert.equal(iso(timers.resumeEnd(at(0), 3 * H)), iso(at(12)));
  assert.equal(iso(timers.resumeEnd(at(0), 20 * H)), iso(at(20)));
  assert.equal(iso(timers.resumeEnd(at(0), 0)), iso(at(12)));
  assert.equal(iso(timers.resumeEnd(at(0), null)), iso(at(12)));
});

test("7-day lifetime counts only non-Hold time", () => {
  const lc = { lifetimeMs: 0, lifetimeSince: at(0), holdReasons: [] };
  assert.equal(timers.activeLifetimeMs(lc, at(10)), 10 * H);
  assert.equal(timers.lifetimeExhausted(lc, at(7 * 24 - 1)), false);
  assert.equal(timers.lifetimeExhausted(lc, at(7 * 24)), true);
  const held = { lifetimeMs: 50 * H, lifetimeSince: null, holdReasons: [HOLD.DONOR_BUSY] };
  assert.equal(timers.activeLifetimeMs(held, at(500)), 50 * H);
});

test("reminders: A1 midpoint, A2 at 6h, T2 3h before or midpoint, T3 6h before, D-9 at 24h", () => {
  const r = (kind, start, end) => timers.remindersFor({ deadline: { kind, startedAt: at(start), at: at(end), pausedRemainingMs: null } });
  assert.equal(iso(r("post_accept", 0, 24)[0].at), iso(at(12)));
  assert.deepEqual(r("post_accept", 0, 24)[0].to, ["donor"]);
  assert.equal(iso(r("post_accept", 0, 13)[0].at), iso(at(6.5)));
  assert.equal(iso(r("a2", 0, 12)[0].at), iso(at(6)));
  assert.deepEqual(r("a2", 0, 12)[0].to, ["seeker"]);
  assert.equal(iso(r("t2", 0, 12)[0].at), iso(at(9)));
  assert.equal(iso(r("t2", 0, 3)[0].at), iso(at(1.5)));
  assert.equal(iso(r("t2", 0, 2)[0].at), iso(at(1)));
  assert.equal(iso(r("t3", 0, 24)[0].at), iso(at(18)));
  assert.deepEqual(r("t3", 0, 24)[0].to, ["donor", "seeker"]);
  assert.deepEqual(r("t3", 0, 6), []);
  assert.equal(iso(r("d9", 0, 72)[0].at), iso(at(24)));
  assert.deepEqual(r("t1", 0, 24), []);
  // a new deadline value gives a new key, so a re-armed reminder is sent again
  assert.notEqual(r("t3", 0, 24)[0].key, r("t3", 0, 48)[0].key);
  // paused deadline: no reminders
  assert.deepEqual(timers.remindersFor({ deadline: { kind: "t2", startedAt: at(0), at: at(12), pausedRemainingMs: 5 * H } }), []);
});

// ------------------------------------------------------------------ T-01 create
test("T-01: new Simple card is Pending with T1 countdown; Unlimited has check-in", () => {
  const lc = newCard({ hours: 48 });
  assert.equal(lc.stage, STAGE.PENDING);
  assert.equal(lc.method, "simple");
  assert.equal(iso(lc.t1ExpiresAt), iso(at(48)));
  assert.equal(lc.deadline.kind, "t1");
  assert.equal(iso(lc.nextDeadlineAt), iso(at(48)));
  assert.equal(sm.chatState(lc), "none");

  const u = newCard({ unlimited: true });
  assert.equal(u.t1ExpiresAt, null);
  assert.equal(u.deadline.at, null);
  assert.equal(iso(u.checkIn.nextAt), iso(at(72)));
  assert.equal(iso(u.nextDeadlineAt), iso(at(72)));
});

// ------------------------------------------------------------------ allowedActions
test("allowedActions per stage and role", () => {
  const p = newCard();
  assert.deepEqual(names(sm.allowedActions(p, "seeker", at(1))), ["cancel_request"]);
  assert.deepEqual(names(sm.allowedActions(p, "donor", at(1))), ["accept", "cant_help_now"]);

  const a = accepted();
  assert.deepEqual(names(sm.allowedActions(a, "seeker", at(2))), ["no_longer_need"]);
  assert.deepEqual(names(sm.allowedActions(a, "donor", at(2))), ["choose", "cant_help_now"]);

  const s = selected();
  assert.deepEqual(names(sm.allowedActions(s, "seeker", at(3))), ["confirm_arrangement", "cancel_arrangement"]);
  assert.deepEqual(names(sm.allowedActions(s, "donor", at(3))), ["cancel_selection"]);

  const c = confirmed();
  assert.deepEqual(names(sm.allowedActions(c, "seeker", at(4))), ["cancel_arrangement", "extend_start_time"]);
  assert.deepEqual(names(sm.allowedActions(c, "donor", at(4))), ["donation_started", "cant_proceed"]);

  const d = started();
  assert.deepEqual(names(sm.allowedActions(d, "seeker", at(5))), ["mark_complete", "donation_didnt_happen"]);
  assert.deepEqual(names(sm.allowedActions(d, "donor", at(5))), ["remind_seeker", "cant_proceed"]);

  const f = act(p, "seeker", "cancel_request", at(1)).lc;
  assert.deepEqual(sm.allowedActions(f, "seeker", at(2)), []);
  assert.deepEqual(sm.allowedActions(f, "donor", at(2)), []);
  // an outsider role sees nothing
  assert.deepEqual(sm.allowedActions(p, "viewer", at(1)), []);
});

test("an action not offered is 409 REQUEST_CHANGED; unknown role too", () => {
  const p = newCard();
  assert.deepEqual(sm.applyAction(p, "seeker", "accept", at(1)), { ok: false, status: 409, code: "REQUEST_CHANGED" });
  assert.equal(sm.applyAction(p, "donor", "mark_complete", at(1)).code, "REQUEST_CHANGED");
  assert.equal(sm.applyAction(p, "viewer", "accept", at(1)).code, "REQUEST_CHANGED");
});

// ------------------------------------------------------------------ Pending
test("T-02 Accept: Accepted, post-Accept window, seeker notified, chat opens", () => {
  const { lc, effects } = act(newCard({ hours: 18 }), "donor", "accept", at(1));
  assert.equal(lc.stage, STAGE.ACCEPTED);
  assert.equal(iso(lc.acceptedAt), iso(at(1)));
  assert.equal(lc.deadline.kind, "post_accept");
  assert.equal(iso(lc.deadline.at), iso(at(18))); // T1 at 18h is between A+12 and A+24
  assert.equal(lc.version, 1);
  assert.deepEqual(effects, [{ kind: "notify", event: "accepted", to: "seeker" }]);
  assert.equal(sm.chatState(lc), "open");
});

test("T-03 Can't Help Now on Pending: Rejected with 24h block", () => {
  const { lc, effects } = act(newCard(), "donor", "cant_help_now", at(1), { reason: "travelling" });
  assert.equal(lc.final.status, FINAL.REJECTED);
  assert.equal(lc.final.byKind, "donor");
  assert.equal(lc.final.cause, "travelling");
  assert.equal(lc.stage, null);
  assert.equal(lc.nextDeadlineAt, null);
  assert.deepEqual(kinds(effects), ["rejection_block", "notify", "offer_find_another"]);
  assert.equal(sm.chatState(lc), "none");
});

test("T-04 Cancel Request: Cancelled by Seeker", () => {
  const { lc, effects } = act(newCard(), "seeker", "cancel_request", at(1));
  assert.equal(lc.final.status, FINAL.CANCELLED_BY_SEEKER);
  assert.deepEqual(effects, [{ kind: "notify", event: "cancelled_by_seeker", to: "donor" }]);
});

test("T-05 T1 lapse: Pending with 'Waiting for seeker's decision' and a 12h window", () => {
  const p = newCard({ hours: 24 });
  assert.equal(sm.dueTrigger(p, at(23.9)), null);
  assert.equal(sm.dueTrigger(p, at(24)), "t1_lapse");
  assert.equal(sm.applyTrigger(p, "t1_lapse", at(20)).code, "NOT_DUE");
  const { lc } = trig(p, "t1_lapse", at(24));
  assert.equal(lc.stage, STAGE.PENDING);
  assert.equal(lc.label, LABEL.WAITING_FOR_SEEKER_DECISION);
  assert.equal(lc.deadline.kind, "pending_decision");
  assert.equal(iso(lc.deadline.at), iso(at(36)));
  assert.deepEqual(names(sm.allowedActions(lc, "seeker", at(25))), ["extend_24h", "make_unlimited", "remove", "find_more_donors"]);
  // donor: Accept is shown disabled during the decision window
  const acc = sm.allowedActions(lc, "donor", at(25)).find((a) => a.action === "accept");
  assert.deepEqual(acc, { action: "accept", enabled: false, reason: "DECISION_WINDOW" });
  assert.deepEqual(sm.applyAction(lc, "donor", "accept", at(25)), { ok: false, status: 409, code: "ACTION_DISABLED", reason: "DECISION_WINDOW" });
});

test("T-06 +24h and Make Unlimited return the card to Pending", () => {
  const w = trig(newCard(), "t1_lapse", at(24)).lc;
  const e = act(w, "seeker", "extend_24h", at(30));
  assert.equal(e.lc.label, null);
  assert.equal(iso(e.lc.t1ExpiresAt), iso(at(54)));
  assert.equal(e.lc.deadline.kind, "t1");
  assert.equal(e.effects[0].push, true);

  const u = act(w, "seeker", "make_unlimited", at(30)).lc;
  assert.equal(u.validity.unlimited, true);
  assert.equal(u.t1ExpiresAt, null);
  assert.equal(u.deadline.kind, null);
  assert.equal(iso(u.checkIn.nextAt), iso(at(102)));
  assert.equal(iso(u.nextDeadlineAt), iso(at(102)));
});

test("T-06 guard: +24h is disabled once 7 days of non-Hold life are used", () => {
  const w = trig(newCard({ hours: 168 }), "t1_lapse", at(168)).lc;
  const ext = sm.allowedActions(w, "seeker", at(169)).find((a) => a.action === "extend_24h");
  assert.deepEqual(ext, { action: "extend_24h", enabled: false, reason: "LIFETIME_7_DAYS" });
  assert.equal(sm.applyAction(w, "seeker", "extend_24h", at(169)).reason, "LIFETIME_7_DAYS");
  // Make Unlimited stays available
  assert.equal(act(w, "seeker", "make_unlimited", at(169)).lc.validity.unlimited, true);
});

test("T-07 Remove and T-08 decision lapse", () => {
  const w = trig(newCard(), "t1_lapse", at(24)).lc;
  assert.equal(act(w, "seeker", "remove", at(25)).lc.final.status, FINAL.CANCELLED_BY_SEEKER);
  assert.equal(sm.dueTrigger(w, at(36)), "pending_decision_lapse");
  const { lc, effects } = trig(w, "pending_decision_lapse", at(36));
  assert.equal(lc.final.status, FINAL.EXPIRED);
  assert.equal(lc.final.byKind, "system");
  assert.deepEqual(kinds(effects), ["notify", "offer_find_another"]);
});

test("Find More Donors leaves the card unchanged", () => {
  const w = trig(newCard(), "t1_lapse", at(24)).lc;
  const r = act(w, "seeker", "find_more_donors", at(25));
  assert.equal(r.lc, w);
  assert.deepEqual(r.effects, [{ kind: "open_add_another_donor" }]);
});

// ------------------------------------------------------------------ Unlimited check-in
test("Unlimited check-in: prompt at 72h, second at +24h, Expired at +24h more (T-42)", () => {
  const u = newCard({ unlimited: true });
  assert.equal(sm.dueTrigger(u, at(71)), null);
  assert.equal(sm.dueTrigger(u, at(72)), "checkin_prompt");
  const p1 = trig(u, "checkin_prompt", at(72)).lc;
  assert.equal(p1.checkIn.prompts, 1);
  assert.equal(iso(p1.nextDeadlineAt), iso(at(96)));
  assert.deepEqual(names(sm.allowedActions(p1, "seeker", at(73))), ["cancel_request", "checkin_still_needed", "checkin_no_longer_needed"]);
  assert.equal(sm.dueTrigger(p1, at(95)), null);
  assert.equal(sm.dueTrigger(p1, at(96)), "checkin_second_prompt");
  const p2 = trig(p1, "checkin_second_prompt", at(96)).lc;
  assert.equal(p2.checkIn.prompts, 2);
  assert.equal(sm.dueTrigger(p2, at(120)), "checkin_unanswered");
  const end = trig(p2, "checkin_unanswered", at(120)).lc;
  assert.equal(end.final.status, FINAL.EXPIRED);
});

test("Unlimited check-in answers: Still Needed restarts 72h; No Longer Needed cancels", () => {
  const p1 = trig(newCard({ unlimited: true }), "checkin_prompt", at(72)).lc;
  const still = act(p1, "seeker", "checkin_still_needed", at(80)).lc;
  assert.equal(still.checkIn.promptedAt, null);
  assert.equal(iso(still.checkIn.nextAt), iso(at(152)));
  assert.equal(iso(still.nextDeadlineAt), iso(at(152)));
  assert.equal(act(p1, "seeker", "checkin_no_longer_needed", at(80)).lc.final.status, FINAL.CANCELLED_BY_SEEKER);
  // Unlimited never offers check-in answers before a prompt
  assert.deepEqual(names(sm.allowedActions(newCard({ unlimited: true }), "seeker", at(1))), ["cancel_request"]);
});

// ------------------------------------------------------------------ Accepted
test("T-15 Can't Help Now after Accept: Withdrawn, no block", () => {
  const { lc, effects } = act(accepted(), "donor", "cant_help_now", at(3));
  assert.equal(lc.final.status, FINAL.WITHDRAWN);
  assert.ok(!kinds(effects).includes("rejection_block"));
  assert.equal(sm.chatState(lc), "read_only");
});

test("T-16 No Longer Need: Ended by Seeker", () => {
  assert.equal(act(accepted(), "seeker", "no_longer_need", at(3)).lc.final.status, FINAL.ENDED_BY_SEEKER);
});

test("T-17 post-Accept lapse opens A2; T-18 Keep; T-19 A2 lapse expires", () => {
  const a = accepted({ hours: 72 }); // accepted at 1h -> window to 25h
  assert.equal(iso(a.deadline.at), iso(at(25)));
  assert.equal(sm.dueTrigger(a, at(25)), "post_accept_lapse");
  const a2 = trig(a, "post_accept_lapse", at(25)).lc;
  assert.equal(a2.stage, STAGE.ACCEPTED);
  assert.equal(a2.label, LABEL.WAITING_FOR_SEEKER_DECISION);
  assert.equal(a2.deadline.kind, "a2");
  assert.equal(iso(a2.deadline.at), iso(at(37)));
  assert.deepEqual(names(sm.allowedActions(a2, "seeker", at(26))), ["keep", "no_longer_need"]);
  assert.deepEqual(sm.allowedActions(a2, "donor", at(26))[0], { action: "choose", enabled: false, reason: "DECISION_WINDOW" });

  const kept = act(a2, "seeker", "keep", at(30)).lc; // T1 = 72h -> min(54, max(72, 42)) = 54
  assert.equal(kept.label, null);
  assert.equal(kept.deadline.kind, "post_accept");
  assert.equal(iso(kept.deadline.at), iso(at(54)));

  const exp = trig(a2, "a2_lapse", at(37)).lc;
  assert.equal(exp.final.status, FINAL.EXPIRED);
  assert.equal(exp.final.cause, "a2_lapse");
});

test("T-18 guard: Keep disabled after 7 days of non-Hold life", () => {
  const a2 = trig(accepted({ hours: 168 }), "post_accept_lapse", at(25)).lc;
  const late = { ...a2, lifetimeMs: 7 * 24 * H, lifetimeSince: null };
  assert.equal(sm.applyAction(late, "seeker", "keep", at(26)).reason, "LIFETIME_7_DAYS");
});

test("T-14 Choose: Seeker Selected, T2 12h, Lock and holds", () => {
  const { lc, effects } = act(accepted(), "donor", "choose", at(2));
  assert.equal(lc.stage, STAGE.SEEKER_SELECTED);
  assert.equal(iso(lc.deadline.at), iso(at(14)));
  assert.deepEqual(kinds(effects), ["lock_start", "hold_donor_other_cards", "hold_unit_candidates", "notify"]);
  assert.equal(effects[1].reason, HOLD.DONOR_BUSY);
  assert.equal(effects[2].reason, HOLD.UNIT_BEING_ARRANGED);
  assert.equal(sm.isCommitted(lc), true);
});

// ------------------------------------------------------------------ Seeker Selected
test("T-20 Confirm: Arrangement Confirmed, T3, contact revealed", () => {
  const { lc, effects } = act(selected({ hours: 72 }), "seeker", "confirm_arrangement", at(3));
  assert.equal(lc.stage, STAGE.ARRANGEMENT_CONFIRMED);
  assert.equal(iso(lc.confirmedAt), iso(at(3)));
  assert.equal(iso(lc.deadline.at), iso(at(72)));
  assert.deepEqual(kinds(effects), ["reveal_contact", "notify"]);
  const u = act(selected({ unlimited: true }), "seeker", "confirm_arrangement", at(3)).lc;
  assert.equal(iso(u.deadline.at), iso(at(51)));
});

test("T-21 Cancel Selection: back to Accepted, fresh window, Lock ends", () => {
  const { lc, effects } = act(selected({ hours: 24 }), "donor", "cancel_selection", at(5));
  assert.equal(lc.stage, STAGE.ACCEPTED);
  assert.equal(lc.selectedAt, null);
  assert.equal(iso(lc.deadline.at), iso(at(24))); // max(5+12, min(29, 24)) = 24
  assert.deepEqual(kinds(effects), ["lock_end", "reactivate_holds", "notify"]);
  assert.equal(sm.isCommitted(lc), false);
});

test("T-22 Cancel Arrangement (seeker) and Can't Proceed (donor)", () => {
  for (const [stageCard, role, action] of [
    [selected(), "seeker", "cancel_arrangement"],
    [confirmed(), "seeker", "cancel_arrangement"],
    [confirmed(), "donor", "cant_proceed"],
  ]) {
    const { lc, effects } = act(stageCard, role, action, at(5));
    assert.equal(lc.final.status, FINAL.ARRANGEMENT_CANCELLED);
    assert.equal(lc.final.byKind, role);
    assert.deepEqual(kinds(effects), ["lock_end", "reactivate_holds", "unit_reopen", "offer_find_another", "notify"]);
    assert.equal(effects[4].to, role === "seeker" ? "donor" : "seeker");
  }
});

test("T-23 T2 lapse: Confirmation Time Ended", () => {
  const s = selected();
  assert.equal(sm.dueTrigger(s, at(14)), "t2_lapse");
  const { lc, effects } = trig(s, "t2_lapse", at(14));
  assert.equal(lc.final.status, FINAL.CONFIRMATION_TIME_ENDED);
  assert.ok(kinds(effects).includes("unit_reopen"));
});

// ------------------------------------------------------------------ Arrangement Confirmed
test("T-25 Extend Start Time: deadline +24h, at most twice", () => {
  let c = confirmed({ hours: 24 }); // T3 = max(24, 3+24) = 27
  assert.equal(iso(c.deadline.at), iso(at(27)));
  c = act(c, "seeker", "extend_start_time", at(10)).lc;
  assert.equal(iso(c.deadline.at), iso(at(51)));
  c = act(c, "seeker", "extend_start_time", at(11)).lc;
  assert.equal(iso(c.deadline.at), iso(at(75)));
  assert.equal(c.t3Extensions, 2);
  assert.deepEqual(sm.allowedActions(c, "seeker", at(12))[1], { action: "extend_start_time", enabled: false, reason: "MAX_EXTENSIONS" });
  assert.equal(sm.applyAction(c, "seeker", "extend_start_time", at(12)).reason, "MAX_EXTENSIONS");
});

test("T-24 Donation Started and T-26 T3 lapse", () => {
  const c = confirmed();
  const d = act(c, "donor", "donation_started", at(4)).lc;
  assert.equal(d.stage, STAGE.DONATION_STARTED);
  assert.equal(d.deadline.kind, "d9");
  assert.equal(iso(d.deadline.at), iso(at(76)));
  assert.equal(sm.dueTrigger(c, at(27)), "t3_lapse");
  const end = trig(c, "t3_lapse", at(27)).lc;
  assert.equal(end.final.status, FINAL.DONATION_NOT_STARTED);
});

// ------------------------------------------------------------------ Donation Started
test("Remind Seeker: from 24h, then every 12h", () => {
  const d = started(); // started at 4h
  const rs = (lc, h) => sm.allowedActions(lc, "donor", at(h)).find((a) => a.action === "remind_seeker");
  assert.equal(rs(d, 27.9).reason, "TOO_EARLY");
  assert.equal(rs(d, 28).enabled, true);
  const after = act(d, "donor", "remind_seeker", at(28)).lc;
  assert.equal(iso(after.lastRemindSeekerAt), iso(at(28)));
  assert.equal(rs(after, 39.9).reason, "RECENTLY_REMINDED");
  assert.equal(rs(after, 40).enabled, true);
});

test("T-27 Mark as Complete: Completed, 90-day eligibility, other cards end", () => {
  const { lc, effects } = act(started(), "seeker", "mark_complete", at(6));
  assert.equal(lc.final.status, FINAL.COMPLETED_SEEKER_CONFIRMED);
  assert.deepEqual(kinds(effects), ["eligibility_90d", "lock_end", "end_donor_held_cards", "end_unit_candidates", "unit_filled", "notify"]);
  assert.equal(effects[2].status, FINAL.DONOR_DONATED_ELSEWHERE);
  assert.equal(effects[3].status, FINAL.UNIT_FILLED);
  assert.equal(sm.chatState(lc), "read_only");
});

test("T-31 D-9 lapse at 72h: Needs Attention with statement buttons and an Admin case", () => {
  const d = started();
  assert.equal(sm.dueTrigger(d, at(75.9)), null);
  assert.equal(sm.dueTrigger(d, at(76)), "d9_lapse");
  const { lc, effects } = trig(d, "d9_lapse", at(76));
  assert.equal(lc.stage, STAGE.NEEDS_ATTENTION);
  assert.equal(lc.nextDeadlineAt, null);
  assert.deepEqual(kinds(effects), ["notify", "prompt_donor_release", "open_case"]);
  assert.deepEqual(sm.allowedActions(lc, "seeker", at(77)).map((a) => a.action), ["mark_complete", "donation_didnt_happen"]);
  assert.deepEqual(sm.allowedActions(lc, "donor", at(77)).map((a) => a.action), ["i_have_donated", "cant_proceed"]);
  assert.equal(sm.isCommitted(lc), true);
  assert.equal(sm.chatState(lc), "open");
});

// ------------------------------------------------------------------ holds
test("T-09 / T-11: hold pauses the countdown and lifetime; resume keeps at least 12h", () => {
  const p = newCard({ hours: 24 }); // T1 at 24h
  const held = sm.addHold(p, HOLD.DONOR_BUSY, at(20));
  assert.equal(held.ok, true);
  assert.deepEqual(held.lc.holdReasons, [HOLD.DONOR_BUSY]);
  assert.equal(held.lc.deadline.pausedRemainingMs, 4 * H);
  assert.equal(held.lc.nextDeadlineAt, null);
  assert.equal(held.lc.lifetimeMs, 20 * H);
  assert.deepEqual(held.effects, [{ kind: "notify", event: "on_hold", to: "seeker" }]);
  // nothing is due while held, even long after the old deadline
  assert.equal(sm.dueTrigger(held.lc, at(100)), null);
  // held donor sees only Can't Help Now and Release on Pending
  assert.deepEqual(names(sm.allowedActions(held.lc, "donor", at(30))), ["cant_help_now", "release"]);

  const res = sm.clearHold(held.lc, HOLD.DONOR_BUSY, at(50));
  assert.deepEqual(res.lc.holdReasons, []);
  assert.equal(iso(res.lc.deadline.at), iso(at(62))); // 4h left -> at least 12h
  assert.equal(iso(res.lc.nextDeadlineAt), iso(at(62)));
  assert.equal(timers.activeLifetimeMs(res.lc, at(60)), 30 * H); // 20h before + 10h after
  assert.deepEqual(res.effects, [{ kind: "notify", event: "active_again", to: "both" }]);
});

test("resume keeps the remaining time when more than 12h are left", () => {
  const a = accepted({ hours: 72 }); // window to 25h
  const held = sm.addHold(a, HOLD.UNIT_BEING_ARRANGED, at(2)).lc; // 23h left
  const res = sm.clearHold(held, HOLD.UNIT_BEING_ARRANGED, at(10)).lc;
  assert.equal(iso(res.deadline.at), iso(at(33)));
});

test("decision windows get a fresh 12h on resume", () => {
  const w = trig(newCard(), "t1_lapse", at(24)).lc; // decision to 36h
  const held = sm.addHold(w, HOLD.UNIT_BEING_ARRANGED, at(35)).lc;
  // a held card shows no decision buttons
  assert.deepEqual(names(sm.allowedActions(held, "seeker", at(35.5))), ["cancel_request"]);
  const res = sm.clearHold(held, HOLD.UNIT_BEING_ARRANGED, at(40)).lc;
  assert.equal(res.deadline.kind, "pending_decision");
  assert.equal(iso(res.deadline.at), iso(at(52)));
});

test("T-10 two reasons: one notice; clearing one keeps the hold silently", () => {
  const p = newCard();
  const one = sm.addHold(p, HOLD.DONOR_BUSY, at(2)).lc;
  const two = sm.addHold(one, HOLD.UNIT_BEING_ARRANGED, at(3));
  assert.deepEqual(two.lc.holdReasons, [HOLD.DONOR_BUSY, HOLD.UNIT_BEING_ARRANGED]);
  assert.deepEqual(two.effects, []);
  assert.equal(two.lc.deadline.pausedRemainingMs, 22 * H); // paused at the first reason
  // the same reason twice is a no-op
  assert.equal(sm.addHold(two.lc, HOLD.DONOR_BUSY, at(4)).lc, two.lc);
  const partial = sm.clearHold(two.lc, HOLD.DONOR_BUSY, at(5));
  assert.deepEqual(partial.lc.holdReasons, [HOLD.UNIT_BEING_ARRANGED]);
  assert.deepEqual(partial.effects, []);
  assert.equal(partial.lc.nextDeadlineAt, null);
  const full = sm.clearHold(partial.lc, HOLD.UNIT_BEING_ARRANGED, at(6));
  assert.equal(iso(full.lc.deadline.at), iso(at(28)));
});

test("Unit Being Arranged notifies the donor; Accepted + Donor Busy shows only Release; chat none", () => {
  const a = accepted();
  assert.deepEqual(sm.addHold(a, HOLD.UNIT_BEING_ARRANGED, at(2)).effects[0].to, "donor");
  const busy = sm.addHold(a, HOLD.DONOR_BUSY, at(2)).lc;
  assert.deepEqual(names(sm.allowedActions(busy, "donor", at(3))), ["release"]);
  assert.equal(sm.chatState(busy), "none");
  const arranging = sm.addHold(a, HOLD.UNIT_BEING_ARRANGED, at(2)).lc;
  assert.deepEqual(names(sm.allowedActions(arranging, "donor", at(3))), ["cant_help_now"]);
  assert.equal(sm.chatState(arranging), "open");
});

test("T-12 Release: Released", () => {
  const busy = sm.addHold(accepted(), HOLD.DONOR_BUSY, at(2)).lc;
  const { lc, effects } = act(busy, "donor", "release", at(3));
  assert.equal(lc.final.status, FINAL.RELEASED);
  assert.equal(lc.holdReasons.length, 0);
  assert.deepEqual(kinds(effects), ["notify", "offer_find_another"]);
});

test("Unlimited Pending resumes its check-in clock after a hold: only non-Hold time counts (Q-SIM-7)", () => {
  const u = newCard({ unlimited: true });
  const held = sm.addHold(u, HOLD.DONOR_BUSY, at(5)).lc;
  assert.equal(held.nextDeadlineAt, null);
  const res = sm.clearHold(held, HOLD.DONOR_BUSY, at(10)).lc;
  assert.equal(iso(res.nextDeadlineAt), iso(at(77)));
});

test("a check-in already asked gets its full 24h of non-Hold time (Q-SIM-7)", () => {
  const asked = trig(newCard({ unlimited: true }), "checkin_prompt", at(72)).lc;
  const held = sm.addHold(asked, HOLD.DONOR_BUSY, at(80)).lc;
  assert.equal(sm.dueTrigger(held, at(200)), null);
  const back = sm.clearHold(held, HOLD.DONOR_BUSY, at(200)).lc; // 8h used, 16h left
  assert.equal(sm.dueTrigger(back, at(215)), null, "it does not end at once");
  assert.equal(iso(back.nextDeadlineAt), iso(at(216)));
  assert.equal(sm.dueTrigger(back, at(216)), "checkin_second_prompt");
});

test("holds cannot be added to committed or final cards", () => {
  assert.equal(sm.addHold(selected(), HOLD.DONOR_BUSY, at(3)).code, "REQUEST_CHANGED");
  const f = act(newCard(), "seeker", "cancel_request", at(1)).lc;
  assert.equal(sm.addHold(f, HOLD.DONOR_BUSY, at(3)).code, "REQUEST_CHANGED");
  // clearing a reason that is not there changes nothing
  const p = newCard();
  assert.equal(sm.clearHold(p, HOLD.DONOR_BUSY, at(3)).lc, p);
});

// ------------------------------------------------------------------ system endings
test("T-13 / T-41 system endings only for non-committed cards", () => {
  const held = sm.addHold(accepted(), HOLD.UNIT_BEING_ARRANGED, at(2)).lc;
  assert.equal(sm.endBySystem(held, FINAL.UNIT_FILLED, at(5)).lc.final.status, FINAL.UNIT_FILLED);
  assert.equal(sm.endBySystem(newCard(), FINAL.DONOR_DONATED_ELSEWHERE, at(5)).lc.final.status, FINAL.DONOR_DONATED_ELSEWHERE);
  assert.equal(sm.endBySystem(newCard(), FINAL.ACCOUNT_CLOSED, at(5)).lc.final.status, FINAL.ACCOUNT_CLOSED);
  assert.equal(sm.endBySystem(selected(), FINAL.UNIT_FILLED, at(5)).code, "COMMITTED");
  assert.equal(sm.endBySystem(newCard(), FINAL.EXPIRED, at(5)).code, "UNKNOWN_ENDING");
});

// ------------------------------------------------------------------ invariants
test("final cards reject every action and trigger; version increases on every change", () => {
  const f = act(newCard(), "seeker", "cancel_request", at(1)).lc;
  assert.equal(f.version, 1);
  assert.equal(sm.applyAction(f, "seeker", "cancel_request", at(2)).code, "REQUEST_CHANGED");
  assert.equal(sm.applyTrigger(f, "t1_lapse", at(30)).code, "REQUEST_CHANGED");
  assert.equal(sm.dueTrigger(f, at(30)), null);
  assert.equal(sm.isFinal(f), true);
  const full = started();
  assert.equal(full.version, 4);
});

test("inputs are never mutated", () => {
  const p = newCard();
  const before = JSON.stringify(p);
  act(p, "donor", "accept", at(1));
  sm.addHold(p, HOLD.DONOR_BUSY, at(1));
  trig(p, "t1_lapse", at(24));
  assert.equal(JSON.stringify(p), before);
});

test("chatState: none before Accept, open while active, read-only after Accept ends", () => {
  assert.equal(sm.chatState(newCard()), "none");
  assert.equal(sm.chatState(accepted()), "open");
  assert.equal(sm.chatState(selected()), "open");
  assert.equal(sm.chatState(confirmed()), "open");
  assert.equal(sm.chatState(started()), "open");
  assert.equal(sm.chatState(act(newCard(), "seeker", "cancel_request", at(1)).lc), "none");
  assert.equal(sm.chatState(act(confirmed(), "donor", "cant_proceed", at(5)).lc), "read_only");
});
