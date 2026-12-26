// Streak Parent Campaign (FD 11, 6.1 to 6.3; T-35 to T-40; UI/UX H): creation, the
// CD-capped windows, T3, the CD and the 12h decision, extensions, Unlimited and its
// check-in, End Campaign and the final status, replacement with the guided offer,
// Adjust Units, holds and suggested donors. In-memory repository, fake clock.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { FINAL, STAGE } = require("../services/requestLifecycle/statuses");
const { makeWorld, T0, H } = require("./helpers/lifecycleWorld");
const sm = require("../services/requestLifecycle/stateMachine");
const timers = require("../services/requestLifecycle/timers");
const { campaignDue, finalStatusOf } = require("../services/requestLifecycle/campaign");

const act = (w, userId, cardId, action, body) => w.svc.act({ userId, cardId, action, body });
const stored = (w, id) => w.db.cards.find((c) => c._id === String(id));
const names = (card) => card.allowedActions.map((a) => a.action);
const find = (card, a) => card.allowedActions.find((x) => x.action === a);
const view = async (w, userId, id) => (await w.svc.getCard({ userId, cardId: id })).card;
const campAct = (w, requestId, action, body = {}) => w.svc.campaignAction({ userId: w.seeker, requestId, action, body });
const camp = async (w, id) => (await w.svc.getCampaign({ userId: w.seeker, requestId: id })).campaign;
async function must(p) {
  const r = await p;
  assert.equal(r.ok, true, `${r.code} ${JSON.stringify(r.skipped || r.reason || "")}`);
  return r;
}
const iso = (ms) => new Date(ms).toISOString();

// A 3-unit Streak sent to donor1, donor2, donor3. T0 is 5 Jan 2026 09:00 PKT.
async function streak({ units = 3, date = null, donors = 3 } = {}) {
  const w = makeWorld();
  const ds = [w.db.donors[0]];
  for (let i = 2; i <= donors; i += 1) ds.push(w.addDonor(i));
  const r = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "streak", bloodGroup: "O+", units, date, donorIds: ds.map((d) => d._id) } }));
  const cardOf = (donorId) => w.db.cards.find((c) => c.donorId === donorId && !c.lc.final.status);
  return { w, r, id: r.request.id, ds, cardOf, userOf: (d) => d.userId };
}
const runCampaign = (w, id) => w.svc.runCampaignTrigger(id);

// ------------------------------------------------------------------ pure rules
test("campaign deadline: end of the chosen date at 24:00 PKT, at least 24h away; no date = creation + 24h", () => {
  const now = new Date(T0);
  assert.equal(timers.campaignDeadline(now, null).toISOString(), iso(T0 + 24 * H));
  assert.equal(timers.campaignDeadline(now, "2026-01-07").toISOString(), "2026-01-07T19:00:00.000Z");
  assert.equal(timers.campaignDeadline(now, "2026-01-05"), null); // ends in 15h
  assert.equal(timers.campaignDeadline(now, "2026-01-06").toISOString(), "2026-01-06T19:00:00.000Z"); // 34h
  assert.equal(timers.campaignDeadline(now, "6 Jan"), null);
});

test("Streak windows (D-50, DR-8, DR-11): min(A + 24h, CD); T3 the later of CD and C + 24h; Unlimited A + 24h and C + 48h", () => {
  const cd = new Date(T0 + 30 * H);
  assert.equal(timers.streakWindowEnd(new Date(T0), cd).toISOString(), iso(T0 + 24 * H));
  assert.equal(timers.streakWindowEnd(new Date(T0 + 20 * H), cd).toISOString(), cd.toISOString());
  assert.equal(timers.streakWindowEnd(new Date(T0), null).toISOString(), iso(T0 + 24 * H));
  assert.equal(timers.streakT3End(new Date(T0), cd, false).toISOString(), cd.toISOString());
  assert.equal(timers.streakT3End(new Date(T0 + 20 * H), cd, false).toISOString(), iso(T0 + 44 * H));
  assert.equal(timers.streakT3End(new Date(T0), null, true).toISOString(), iso(T0 + 48 * H));
  assert.equal(timers.streakResumeEnd(new Date(T0), 2 * H, cd).toISOString(), iso(T0 + 12 * H));
  assert.equal(timers.streakResumeEnd(new Date(T0 + 25 * H), 2 * H, cd).toISOString(), cd.toISOString());
  assert.equal(timers.extendedDeadline(cd, new Date(T0), 2).toISOString(), iso(T0 + 78 * H));
  assert.equal(timers.extendedDeadline(cd, new Date(T0 + 40 * H), 1).toISOString(), iso(T0 + 64 * H));
});

test("final campaign status: Fulfilled, Partially Fulfilled (k of N), Not Fulfilled", () => {
  assert.equal(finalStatusOf(3, 3), "fulfilled");
  assert.equal(finalStatusOf(1, 3), "partially_fulfilled");
  assert.equal(finalStatusOf(0, 3), "not_fulfilled");
  assert.equal(campaignDue({ status: "active", cd: new Date(T0), unlimited: false }, new Date(T0)), "cd_reached");
  assert.equal(campaignDue({ status: "closing" }, new Date(T0)), null);
});

// ------------------------------------------------------------------ create
test("create: one Parent Campaign, N Units, one card per donor, Units without a donor stay open", async () => {
  const w = makeWorld();
  const d2 = w.addDonor(2);
  const r = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "streak", bloodGroup: "O+", units: 3, donorIds: ["donor1", d2._id] } }));
  assert.equal(r.status, 201);
  assert.equal(w.db.units.length, 3);
  assert.equal(w.db.cards.length, 2);
  for (const c of w.db.cards) {
    assert.equal(c.lc.method, "streak");
    assert.equal(c.lc.stage, STAGE.PENDING);
    assert.equal(new Date(c.lc.cd).getTime(), T0 + 24 * H);
    assert.equal(c.lc.deadline.kind, "cd");
    assert.equal(c.lc.nextDeadlineAt, null); // the campaign runs the CD
  }
  assert.equal(r.campaign.status, "active");
  assert.equal(r.campaign.unitsTotal, 3);
  assert.deepEqual(r.campaign.counts, { completed: 0, in_progress: 2, open: 1 });
  assert.equal(r.campaign.cd, iso(T0 + 24 * H));
  // The card says "Unit n of N" and the CD
  const v = await view(w, w.donorUser, w.db.cards[0]._id);
  assert.equal(v.method, "streak");
  assert.equal(v.campaign.unitNumber, 1);
  assert.equal(v.campaign.unitsTotal, 3);
  assert.equal(v.deadline.kind, "cd");
  // The donor was notified of a new request
  assert.ok(w.db.pushes.some((p) => p.userId === w.donorUser && p.data.event === "request_received"));
});

test("create refusals: units 2 to 20, a valid date, at least one donor, at most one donor per unit, a restricted seeker", async () => {
  const w = makeWorld();
  const c = (body) => w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "streak", bloodGroup: "O+", units: 3, donorIds: ["donor1"], ...body } });
  assert.equal((await c({ units: 1 })).code, "INVALID_UNITS");
  assert.equal((await c({ units: 21 })).code, "INVALID_UNITS");
  assert.equal((await c({ date: "2026-01-05" })).code, "INVALID_CAMPAIGN_DATE");
  assert.equal((await c({ donorIds: [] })).code, "DONOR_REQUIRED");
  assert.equal((await c({ units: 2, donorIds: ["donor1", "donor2", "donor3"] })).code, "TOO_MANY_DONORS");
  assert.equal((await c({ bloodGroup: "Z" })).code, "INVALID_BLOOD_GROUP");
  w.db.restrictions.push({ _id: "r1", userId: w.seeker, role: "seeker", until: new Date(T0 + 48 * H), liftedAt: null });
  assert.equal((await c({})).code, "SEEKER_RESTRICTED");
});

test("create: a committed donor is skipped and the rest still go; nobody requestable creates nothing", async () => {
  const w = makeWorld();
  const d2 = w.addDonor(2);
  w.db.donors[0].commitmentCardId = "elsewhere";
  const r = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "streak", bloodGroup: "O+", units: 2, donorIds: ["donor1", d2._id] } }));
  assert.deepEqual(r.skipped, [{ donorId: "donor1", code: "DONOR_COMMITTED" }]);
  assert.equal(r.sent.length, 1);
  d2.commitmentCardId = "x";
  w.db.donors.find((d) => d._id === d2._id).commitmentCardId = "x";
  const none = await w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "streak", bloodGroup: "O+", units: 2, donorIds: ["donor1"] } });
  assert.equal(none.code, "NO_DONOR_AVAILABLE");
  assert.equal(w.db.requests.length, 1);
});

// ------------------------------------------------------------------ card stages
test("Streak cards: no T1 choices, no 7-day lifetime, no Add Another Donor; Accept window min(A + 24h, CD)", async () => {
  const { w, id, cardOf } = await streak();
  const c1 = cardOf("donor1");
  assert.deepEqual(names(await view(w, w.seeker, c1._id)), ["cancel_request"]);
  assert.deepEqual(names(await view(w, w.donorUser, c1._id)), ["accept", "cant_help_now"]);
  assert.equal((await w.svc.addDonor({ seekerUserId: w.seeker, requestId: id, body: { donorId: "donor9" } })).code, "METHOD_NOT_AVAILABLE");
  // Accept 2h in: the window is A + 24h (CD is 22h later) -> capped at the CD
  w.advance(2);
  await must(act(w, w.donorUser, c1._id, "accept"));
  const lc = stored(w, c1._id).lc;
  assert.equal(new Date(lc.deadline.at).getTime(), T0 + 24 * H);
  assert.equal(lc.deadline.capped, true);
  assert.equal(lc.nextDeadlineAt, null);
  assert.equal(sm.dueTrigger(lc, new Date(T0 + 25 * H)), null); // the campaign decides at the CD
});

test("an uncapped Streak window lapses into A2 (12h, capped at the CD); Keep gives min(K + 24h, CD); A2 lapse expires and reopens the Unit", async () => {
  const { w, cardOf } = await streak({ date: "2026-01-08" }); // CD 8 Jan 24:00 PKT = T0 + 87h
  const c1 = cardOf("donor1");
  await must(act(w, w.donorUser, c1._id, "accept"));
  assert.equal(new Date(stored(w, c1._id).lc.deadline.at).getTime(), T0 + 24 * H);
  w.advance(24);
  assert.equal((await w.svc.runDueTrigger(c1._id)).trigger, "post_accept_lapse");
  assert.equal(stored(w, c1._id).lc.deadline.kind, "a2");
  assert.equal(new Date(stored(w, c1._id).lc.deadline.at).getTime(), T0 + 36 * H);
  assert.deepEqual(names(await view(w, w.seeker, c1._id)), ["keep", "no_longer_need"]);
  await must(act(w, w.seeker, c1._id, "keep"));
  assert.equal(new Date(stored(w, c1._id).lc.deadline.at).getTime(), T0 + 48 * H);
  w.advance(24);
  await w.svc.runDueTrigger(c1._id); // window lapses again -> A2
  w.advance(12);
  assert.equal((await w.svc.runDueTrigger(c1._id)).trigger, "a2_lapse");
  assert.equal(stored(w, c1._id).lc.final.status, FINAL.EXPIRED);
  const unit = w.db.units.find((u) => u._id === c1.lc.unitId);
  assert.equal(new Date(unit.offerUntil).getTime(), T0 + 60 * H + 12 * H);
});

test("T3 on a Streak card is the later of the CD and Confirm + 24h; completing fills the Unit", async () => {
  const { w, id, cardOf } = await streak();
  const c1 = cardOf("donor1");
  await must(act(w, w.donorUser, c1._id, "accept"));
  await must(act(w, w.donorUser, c1._id, "choose"));
  w.advance(1);
  await must(act(w, w.seeker, c1._id, "confirm_arrangement"));
  assert.equal(new Date(stored(w, c1._id).lc.deadline.at).getTime(), T0 + 25 * H); // C + 24h > CD
  await must(act(w, w.donorUser, c1._id, "donation_started"));
  await must(act(w, w.seeker, c1._id, "mark_complete"));
  assert.equal(w.db.units.find((u) => u._id === c1.lc.unitId).state, "filled");
  const c = await camp(w, id);
  assert.equal(c.counts.completed, 1);
  assert.equal(c.status, "active");
});

// ------------------------------------------------------------------ the CD (T-35)
test("at the CD the campaign awaits the seeker's decision for 12h; Pending and capped Accepted cards freeze; committed and held cards don't", async () => {
  const { w, id, ds, cardOf } = await streak({ units: 4, donors: 4 });
  const [c1, c2, c3, c4] = ds.map((d) => cardOf(d._id));
  // c2 accepted (capped at the CD); c3 committed; c4 held (its donor committed elsewhere)
  w.advance(1);
  await must(act(w, ds[1].userId, c2._id, "accept"));
  await must(act(w, ds[2].userId, c3._id, "accept"));
  await must(act(w, ds[2].userId, c3._id, "choose"));
  const other = w.addSeeker("user-other");
  const o = await must(w.svc.createSimpleRequest({ seekerUserId: other, body: { donorId: ds[3]._id, bloodGroup: "O+" } }));
  await must(act(w, ds[3].userId, c4._id, "accept"));
  await must(act(w, ds[3].userId, o.card.id, "accept"));
  await must(act(w, ds[3].userId, o.card.id, "choose"));
  assert.deepEqual(stored(w, c4._id).lc.holdReasons, ["donor_busy"]);

  w.advance(23); // the CD
  assert.equal((await runCampaign(w, id)).trigger, "cd_reached");
  const c = await camp(w, id);
  assert.equal(c.status, "awaiting_decision");
  assert.equal(c.decisionDueAt, iso(T0 + 36 * H));
  assert.equal(stored(w, c1._id).lc.label, "frozen_campaign");
  assert.equal(stored(w, c2._id).lc.label, "frozen_campaign");
  assert.equal(stored(w, c3._id).lc.stage, STAGE.SEEKER_SELECTED);
  assert.equal(stored(w, c3._id).lc.label, null);
  assert.deepEqual(stored(w, c4._id).lc.holdReasons, ["donor_busy"]);
  assert.equal(stored(w, c4._id).lc.label, null);
  // Accept / Choose / Keep disabled with the reason
  assert.equal(find(await view(w, w.donorUser, c1._id), "accept").reason, "CAMPAIGN_FROZEN");
  assert.equal(find(await view(w, ds[1].userId, c2._id), "choose").reason, "CAMPAIGN_FROZEN");
  assert.equal((await view(w, w.donorUser, c1._id)).deadline.kind, "campaign_decision");
  // The seeker is asked to decide (Push); Find Another Donor waits
  assert.ok(w.db.pushes.some((p) => p.userId === w.seeker && p.data.event === "campaign_decision"));
  assert.equal(c.allowed.findAnother, false);
  assert.equal(c.allowed.findAnotherReason, "CAMPAIGN_DECISION_PENDING");
  // A second run does nothing
  assert.equal((await runCampaign(w, id)).trigger, null);
});

test("extension (T-36): +2 days from the later of CD and now; frozen cards resume, Accepted get min(E + 24h, new CD), donors notified", async () => {
  const { w, id, ds, cardOf } = await streak({ units: 2, donors: 2 });
  const [c1, c2] = ds.map((d) => cardOf(d._id));
  w.advance(1);
  await must(act(w, ds[1].userId, c2._id, "accept"));
  w.advance(23);
  await runCampaign(w, id);
  w.advance(2); // T0 + 26h, decision pending
  const r = await must(campAct(w, id, "extend", { days: 2 }));
  assert.equal(r.campaign.status, "active");
  assert.equal(r.campaign.cd, iso(T0 + 26 * H + 48 * H));
  assert.equal(r.renewed, 2);
  assert.equal(stored(w, c1._id).lc.label, null);
  assert.equal(stored(w, c1._id).lc.deadline.kind, "cd");
  assert.equal(new Date(stored(w, c2._id).lc.deadline.at).getTime(), T0 + 50 * H); // E + 24h
  assert.equal(find(await view(w, ds[1].userId, c2._id), "choose").enabled, true);
  assert.ok(w.db.pushes.some((p) => p.userId === ds[1].userId && p.data.event === "card_renewed"));
  assert.equal((await campAct(w, id, "extend", { days: 4 })).code, "INVALID_EXTENSION");
});

test("early extension recalculates a window capped at the old CD as min(A + 24h, new CD); uncapped windows don't change", async () => {
  const { w, id, ds, cardOf } = await streak({ units: 2, donors: 2 });
  const [c1, c2] = ds.map((d) => cardOf(d._id));
  await must(act(w, w.donorUser, c1._id, "accept")); // A = T0: window T0 + 24h = CD (capped)
  w.advance(10);
  await must(act(w, ds[1].userId, c2._id, "accept")); // capped at CD
  const r = await must(campAct(w, id, "extend", { days: 1 }));
  assert.equal(r.campaign.cd, iso(T0 + 48 * H));
  assert.equal(new Date(stored(w, c1._id).lc.deadline.at).getTime(), T0 + 24 * H); // A + 24h
  assert.equal(new Date(stored(w, c2._id).lc.deadline.at).getTime(), T0 + 34 * H);
  assert.equal(stored(w, c2._id).lc.deadline.capped, false);
  assert.ok(stored(w, c2._id).lc.nextDeadlineAt);
});

test("no answer in 12h ends the campaign: open cards end as Campaign Ended; committed run on; final when the last one ends", async () => {
  const { w, id, ds, cardOf } = await streak({ units: 3, donors: 3 });
  const [c1, c2, c3] = ds.map((d) => cardOf(d._id));
  await must(act(w, w.donorUser, c1._id, "accept"));
  await must(act(w, w.donorUser, c1._id, "choose"));
  await must(act(w, w.seeker, c1._id, "confirm_arrangement"));
  await must(act(w, w.donorUser, c1._id, "donation_started"));
  w.advance(24);
  await runCampaign(w, id);
  w.advance(12);
  assert.equal((await runCampaign(w, id)).trigger, "decision_lapse");
  let c = await camp(w, id);
  assert.equal(c.status, "closing");
  assert.equal(stored(w, c2._id).lc.final.status, FINAL.CAMPAIGN_ENDED);
  assert.equal(stored(w, c3._id).lc.final.status, FINAL.CAMPAIGN_ENDED);
  assert.ok(w.db.pushes.some((p) => p.userId === ds[1].userId && p.data.event === "campaign_ended"));
  assert.equal(stored(w, c1._id).lc.stage, STAGE.DONATION_STARTED);
  // Freed slots never reopen; the committed card finishes; then Partially Fulfilled
  assert.equal(c.allowed.findAnother, false);
  await must(act(w, w.seeker, c1._id, "mark_complete"));
  c = await camp(w, id);
  assert.equal(c.status, "partially_fulfilled");
  assert.equal(c.counts.completed, 1);
  assert.ok(w.db.notes.some((n) => n.userId === w.seeker && n.data.event === "campaign_partially_fulfilled"));
});

test("End Campaign with nothing committed is final at once (Not Fulfilled); every Unit completed is Fulfilled", async () => {
  const a = await streak({ units: 2, donors: 2 });
  const r = await must(campAct(a.w, a.id, "end_campaign"));
  assert.equal(r.campaign.status, "not_fulfilled");
  assert.ok(a.w.db.cards.every((c) => c.lc.final.status === FINAL.CAMPAIGN_ENDED));

  const b = await streak({ units: 2, donors: 2 });
  for (const d of b.ds) {
    const card = b.cardOf(d._id);
    await must(act(b.w, d.userId, card._id, "accept"));
    await must(act(b.w, d.userId, card._id, "choose"));
    await must(act(b.w, b.w.seeker, card._id, "confirm_arrangement"));
    await must(act(b.w, d.userId, card._id, "donation_started"));
    await must(act(b.w, b.w.seeker, card._id, "mark_complete"));
  }
  const c = await camp(b.w, b.id);
  assert.equal(c.status, "fulfilled");
  assert.ok(b.w.db.pushes.some((p) => p.userId === b.w.seeker && p.data.event === "campaign_fulfilled"));
});

// ------------------------------------------------------------------ replacement (FD 11.3)
test("a rejection reopens the Unit with a 12h guided offer; Find Another Donor sends one new card to the same Unit; history kept", async () => {
  const { w, id, ds, cardOf } = await streak({ units: 2, donors: 2 });
  const c1 = cardOf("donor1");
  await must(act(w, w.donorUser, c1._id, "cant_help_now"));
  let c = await camp(w, id);
  const unit = c.units.find((u) => u.state === "open");
  assert.equal(unit.offerUntil, iso(T0 + 12 * H));
  // One Push for the one ending (D-55 C); the open Unit is also recorded In-App
  assert.deepEqual(w.db.pushes.filter((p) => p.userId === w.seeker).map((p) => p.data.event), ["rejected"]);
  assert.ok(w.db.notes.some((n) => n.userId === w.seeker && n.data.event === "unit_reopened"));
  // The rejecting donor can't be sent again for 24h; a new donor can
  assert.equal((await w.svc.findAnotherDonor({ seekerUserId: w.seeker, requestId: id, unitId: unit.id, body: { donorId: "donor1" } })).code, "REJECTION_BLOCK");
  const d3 = w.addDonor(3);
  const r = await must(w.svc.findAnotherDonor({ seekerUserId: w.seeker, requestId: id, unitId: unit.id, body: { donorId: d3._id } }));
  assert.equal(r.card.unitId, unit.id);
  // One card per Unit at a time
  const d4 = w.addDonor(4);
  assert.equal((await w.svc.findAnotherDonor({ seekerUserId: w.seeker, requestId: id, unitId: unit.id, body: { donorId: d4._id } })).code, "UNIT_HAS_CARD");
  c = await camp(w, id);
  assert.equal(c.unitsTotal, 2);
  const u = c.units.find((x) => x.id === unit.id);
  assert.equal(u.state, "in_progress");
  assert.equal(u.offerUntil, null);
  assert.deepEqual(u.attempts.map((a) => a.number), [2, 1]); // newest first
  assert.equal(u.attempts[1].final.status, FINAL.REJECTED);
  // A filled Unit can't take a replacement
  assert.equal((await w.svc.findAnotherDonor({ seekerUserId: w.seeker, requestId: id, unitId: "nope", body: { donorId: d4._id } })).code, "NOT_FOUND");
  void ds;
});

test("after the 12h offer nothing ends: the Unit stays open and Find Another Donor stays while the campaign is Active", async () => {
  const { w, id } = await streak({ units: 2, donors: 1, date: "2026-01-08" });
  w.advance(13);
  const c = await camp(w, id);
  const open = c.units.find((u) => u.state === "open");
  assert.equal(open.offerUntil, null);
  assert.equal(c.allowed.findAnother, true);
  const d5 = w.addDonor(5);
  await must(w.svc.findAnotherDonor({ seekerUserId: w.seeker, requestId: id, unitId: open.id, body: { donorId: d5._id } }));
});

// ------------------------------------------------------------------ Adjust Units (FD 11.4)
test("Adjust Units: add open Units (not under 12h to the CD); remove open, Pending or Accepted Units; never committed or filled; 2 to 20", async () => {
  const { w, id, ds, cardOf } = await streak({ units: 3, donors: 3 });
  const [c1, c2, c3] = ds.map((d) => cardOf(d._id));
  let r = await must(campAct(w, id, "adjust_units", { add: 2 }));
  assert.equal(r.campaign.unitsTotal, 5);
  assert.equal(r.addedUnitIds.length, 2);
  assert.equal(w.db.requests[0].unitsTotal, 5);
  // c1 committed, c2 accepted, c3 pending
  await must(act(w, w.donorUser, c1._id, "accept"));
  await must(act(w, w.donorUser, c1._id, "choose"));
  await must(act(w, ds[1].userId, c2._id, "accept"));
  const unitOf = (card) => card.lc.unitId;
  assert.equal((await campAct(w, id, "adjust_units", { remove: [unitOf(c1)] })).code, "UNIT_NOT_REMOVABLE");
  r = await must(campAct(w, id, "adjust_units", { remove: [unitOf(c2), unitOf(c3), r.addedUnitIds[0]] }));
  assert.equal(r.campaign.unitsTotal, 2);
  assert.equal(stored(w, c2._id).lc.final.status, FINAL.ENDED_BY_SEEKER);
  assert.equal(stored(w, c3._id).lc.final.status, FINAL.CANCELLED_BY_SEEKER);
  assert.ok(w.db.pushes.some((p) => p.userId === ds[2].userId && p.data.event === "cancelled_by_seeker"));
  // No guided offer for a removed Unit, and no 24h block
  assert.ok(!w.db.notes.some((n) => n.data.event === "unit_reopened"));
  assert.equal((await campAct(w, id, "adjust_units", { remove: [r.addedUnitIds ? "x" : "x"] })).code, "INVALID_UNITS");
  // Under 12h to the CD adding needs an extension first
  w.advance(13);
  assert.equal((await campAct(w, id, "adjust_units", { add: 1 })).code, "ADJUST_NEEDS_12H");
  const c = await camp(w, id);
  assert.equal(c.allowed.increase, false);
  assert.equal(c.allowed.increaseReason, "ADJUST_NEEDS_12H");
  assert.equal((await campAct(w, id, "adjust_units", { add: 19 })).code, "INVALID_UNITS");
});

test("Adjust Units: a Unit whose donor commits in the same moment is kept", async () => {
  const { w, id, ds, cardOf } = await streak({ units: 4, donors: 4 });
  const [c1, c2] = ds.map((d) => cardOf(d._id));
  await must(act(w, w.donorUser, c1._id, "accept"));
  const original = w.repo.casRequest;
  w.repo.casRequest = async (...args) => {
    w.repo.casRequest = original;
    const r = await original(...args);
    await must(act(w, w.donorUser, c1._id, "choose"));
    return r;
  };
  const r = await must(campAct(w, id, "adjust_units", { remove: [c1.lc.unitId, c2.lc.unitId] }));
  assert.deepEqual(r.removedUnitIds, [c2.lc.unitId]);
  assert.equal(r.campaign.unitsTotal, 3);
  assert.equal(w.db.requests[0].unitsTotal, 3);
  assert.equal(stored(w, c1._id).lc.stage, STAGE.SEEKER_SELECTED);
  assert.notEqual(w.db.units.find((u) => u._id === c1.lc.unitId).state, "removed");
});

// ------------------------------------------------------------------ Unlimited (D-20, Q-STK-13)
test("Unlimited: no CD, windows A + 24h, T3 C + 48h; check-in every 72h; two unanswered prompts end the campaign", async () => {
  const { w, id, cardOf } = await streak({ units: 2, donors: 2 });
  const c1 = cardOf("donor1");
  w.advance(2);
  const r = await must(campAct(w, id, "make_unlimited"));
  assert.equal(r.campaign.unlimited, true);
  assert.equal(r.campaign.cd, null);
  assert.equal(stored(w, c1._id).lc.cd, null);
  await must(act(w, w.donorUser, c1._id, "accept"));
  assert.equal(new Date(stored(w, c1._id).lc.deadline.at).getTime(), T0 + 26 * H);
  await must(act(w, w.donorUser, c1._id, "choose"));
  await must(act(w, w.seeker, c1._id, "confirm_arrangement"));
  assert.equal(new Date(stored(w, c1._id).lc.deadline.at).getTime(), T0 + 50 * H);
  // check-in
  w.advance(72);
  assert.equal((await runCampaign(w, id)).trigger, "checkin_prompt");
  assert.equal((await camp(w, id)).allowed.checkIn, true);
  await must(campAct(w, id, "checkin_still_needed"));
  w.advance(72);
  assert.equal((await runCampaign(w, id)).trigger, "checkin_prompt");
  w.advance(24);
  assert.equal((await runCampaign(w, id)).trigger, "checkin_second_prompt");
  w.advance(24);
  assert.equal((await runCampaign(w, id)).trigger, "checkin_unanswered");
  assert.equal((await camp(w, id)).status, "closing"); // c1 is committed and runs on
  assert.equal(stored(w, cardOf("donor2") ? cardOf("donor2")._id : w.db.cards[1]._id).lc.final.status, FINAL.CAMPAIGN_ENDED);
});

// ------------------------------------------------------------------ holds (FD 7)
test("a held Streak card resumes with at least 12h but never past the CD", async () => {
  const { w, cardOf } = await streak({ units: 2, donors: 2, date: "2026-01-08" }); // CD 8 Jan 24:00 PKT = T0 + 87h
  const c1 = cardOf("donor1");
  await must(act(w, w.donorUser, c1._id, "accept")); // window T0 + 24h
  const other = w.addSeeker("user-other");
  const o = await must(w.svc.createSimpleRequest({ seekerUserId: other, body: { donorId: "donor1", bloodGroup: "O+" } }));
  await must(act(w, w.donorUser, o.card.id, "accept"));
  w.advance(20);
  await must(act(w, w.donorUser, o.card.id, "choose")); // c1 held with 4h left
  assert.deepEqual(stored(w, c1._id).lc.holdReasons, ["donor_busy"]);
  w.advance(10);
  await must(act(w, w.donorUser, o.card.id, "cancel_selection"));
  assert.equal(new Date(stored(w, c1._id).lc.deadline.at).getTime(), T0 + 42 * H); // now + 12h
  // Near the CD the resume is capped at the CD
  for (let i = 0; i < 5; i += 1) {
    await must(act(w, w.donorUser, o.card.id, "choose"));
    w.advance(10); // inside the 12h of T2 each time, to T0 + 80h
    await must(act(w, w.donorUser, o.card.id, "cancel_selection"));
  }
  const lc = stored(w, c1._id).lc;
  assert.equal(new Date(lc.deadline.at).getTime(), T0 + 87 * H);
  assert.equal(lc.deadline.capped, true);
});

test("a card that becomes active again while the decision is pending is frozen at once", async () => {
  const { w, id, cardOf } = await streak({ units: 2, donors: 2, date: "2026-01-06" }); // CD 6 Jan 24:00 PKT = T0 + 39h
  const c1 = cardOf("donor1");
  w.advance(30);
  await must(act(w, w.donorUser, c1._id, "accept"));
  await must(act(w, w.donorUser, c1._id, "choose"));
  w.advance(9);
  await runCampaign(w, id);
  await must(act(w, w.donorUser, c1._id, "cancel_selection"));
  assert.equal(stored(w, c1._id).lc.label, "frozen_campaign");
  assert.equal(find(await view(w, w.donorUser, c1._id), "choose").reason, "CAMPAIGN_FROZEN");
});

// ------------------------------------------------------------------ suggestions (H.3, H.4)
test("suggested donors: never active with the seeker, committed, resting or blocked by a rejection; fewest open requests first", async () => {
  const { w, id, ds } = await streak({ units: 2, donors: 2 });
  const d3 = w.addDonor(3);
  const d4 = w.addDonor(4);
  const d5 = w.addDonor(5);
  d5.commitmentCardId = "x";
  const d6 = w.addDonor(6);
  d6.nextAvailableDate = new Date(T0 + 30 * 24 * H);
  // d3 has two open requests from other seekers, d4 none
  for (const s of ["s-a", "s-b"]) {
    w.addSeeker(s);
    await must(w.svc.createSimpleRequest({ seekerUserId: s, body: { donorId: d3._id, bloodGroup: "O+" } }));
  }
  const r = await must(w.svc.suggestDonors({ seekerUserId: w.seeker, query: { requestId: id, count: 5 } }));
  assert.deepEqual(r.donors.map((d) => d._id), [d4._id, d3._id]);
  assert.deepEqual(r.donors[1].lifecycle, { openCardId: null, rejectionBlockUntil: null, pending: 2, accepted: 0, open: 2, seekability: 80 });
  assert.ok(!r.donors.some((d) => ds.map((x) => x._id).includes(d._id)));
  // The next page goes on after the last donor, even when that donor was asked meanwhile
  const p1 = await must(w.svc.suggestDonors({ seekerUserId: w.seeker, query: { requestId: id, count: 1 } }));
  assert.deepEqual([p1.donors.map((d) => d._id), p1.total], [[d4._id], 2]);
  await must(w.svc.createSimpleRequest({ seekerUserId: "s-a", body: { donorId: d4._id, bloodGroup: "O+" } }));
  const p2 = await must(w.svc.suggestDonors({ seekerUserId: w.seeker, query: { requestId: id, count: 1, cursor: p1.nextCursor } }));
  assert.ok(p2.donors.every((d) => [d3._id, d4._id].includes(d._id)));
  assert.equal(p2.total, null);
  const p3 = await must(w.svc.suggestDonors({ seekerUserId: w.seeker, query: { requestId: id, count: 5, cursor: p2.nextCursor } }));
  assert.equal(p3.donors.at(-1)._id, d3._id);
  assert.equal(p3.nextCursor, null);
  // A cursor belongs to one list: not to another blood group, nor to a made-up value
  for (const query of [{ bloodGroup: "A+", cursor: p1.nextCursor }, { requestId: id, cursor: "nonsense" }]) {
    assert.equal((await w.svc.suggestDonors({ seekerUserId: w.seeker, query })).code, "INVALID_CURSOR");
  }
  // Without a campaign yet (the create flow): by blood group
  const fresh = await must(w.svc.suggestDonors({ seekerUserId: "user-new", query: { bloodGroup: "O+", count: 20 } }));
  assert.ok(fresh.donors.length >= 4);
});

test("suggested donors for a Simple Request: its own blood group and place, nearest city first, never a donor already asked", async () => {
  const { makeWorld } = require("./helpers/lifecycleWorld");
  const w = makeWorld();
  Object.assign(w.db.addresses[0], { coords: { latitude: 31.52, longitude: 74.35 } });
  const { card } = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+" } }));
  const place = (n, extra) => Object.assign(w.addDonor(n), extra);
  place(2, { district: "Karachi", province: "Sindh" });
  const local = place(3, { district: " lahore", province: "Punjab", location: { latitude: 31.53, longitude: 74.36 } });
  const shy = place(4, { district: "Lahore", showExactDistance: false, location: { latitude: 31.53, longitude: 74.36 } });
  place(5, { bloodType: "A+", district: "Lahore" });
  // Shares their profile with nearby seekers only, and is far away
  place(6, { visibilityScope: "nearby", district: "Karachi", location: { latitude: 24.86, longitude: 67.01 } });
  const sameProvince = place(7, { district: "Multan", province: "Punjab" });
  const r = await must(w.svc.suggestDonors({ seekerUserId: w.seeker, query: { requestId: card.requestId, bloodGroup: "A+", city: "Karachi" } }));
  assert.deepEqual(r.donors.map((d) => d._id), [local._id, shy._id, sameProvince._id]);
  assert.ok(r.donors[0].distance.km > 0 && r.donors[0].distance.km < 3);
  assert.equal(r.donors[1].distance.km, null);
  assert.ok(r.donors[1].distance.band);
  assert.doesNotMatch(JSON.stringify(r.donors), /mobileNumber|latitude/);
  // Only the seeker who owns the request
  w.addSeeker("other");
  assert.equal((await w.svc.suggestDonors({ seekerUserId: "other", query: { requestId: card.requestId } })).code, "NOT_FOUND");
  // A new request: the place of the chosen saved address, which must be the seeker's own
  const fresh = await must(w.svc.suggestDonors({ seekerUserId: w.seeker, query: { bloodGroup: "O+", addressId: "addr2" } }));
  assert.equal(fresh.donors[0]._id, "donor2");
  assert.equal((await w.svc.suggestDonors({ seekerUserId: "other", query: { bloodGroup: "O+", addressId: "addr2" } })).code, "NOT_FOUND");
});

test("only the campaign's seeker can read or change it", async () => {
  const { w, id } = await streak({ units: 2, donors: 2 });
  assert.equal((await w.svc.getCampaign({ userId: "someone", requestId: id })).code, "NOT_FOUND");
  assert.equal((await w.svc.campaignAction({ userId: "someone", requestId: id, action: "end_campaign" })).code, "NOT_FOUND");
  assert.equal((await w.svc.campaignAction({ userId: w.seeker, requestId: id, action: "explode" })).code, "UNKNOWN_ACTION");
  assert.equal((await campAct(w, id, "end_campaign", { version: 99 })).code, "REQUEST_CHANGED");
});

test("worker: due campaigns are picked up by the same tick as cards", async () => {
  const { createLifecycleWorker } = require("../services/requestLifecycle/worker");
  const { w, id } = await streak({ units: 2, donors: 2 });
  const worker = createLifecycleWorker({ repo: w.repo, service: w.svc, clock: () => new Date(w.clock.now), log: { log() {}, error() {} } });
  w.advance(24);
  assert.ok((await worker.tick()) >= 1);
  assert.equal((await camp(w, id)).status, "awaiting_decision");
});

test("Seeker Home counts a Streak campaign as one active request (N-6); the donor counts their own card", async () => {
  const { w, ds } = await streak({ units: 3, donors: 3 });
  const home = await must(w.svc.home({ userId: w.seeker, role: "seeker" }));
  assert.equal(home.activeCount, 1);
  const dh = await must(w.svc.home({ userId: ds[1].userId, role: "donor" }));
  assert.equal(dh.activeCount, 1);
  assert.equal(dh.top.campaign.unitNumber, 2);
});

test("a Streak card and a campaign validate against the models; capped, cd and frozenFrom are kept", () => {
  const mongoose = require("mongoose");
  const { DonationRequest } = require("../models/formModel");
  const BloodRequest = require("../models/bloodRequestModel");
  const oid = () => new mongoose.Types.ObjectId();
  const cd = new Date(T0 + 24 * H);
  let lc = sm.newStreakCard({ parentRequestId: oid(), unitId: oid(), cd, now: new Date(T0) });
  lc = sm.applyAction(lc, "donor", "accept", new Date(T0 + 2 * H)).lc;
  lc = sm.freezeForDecision(lc, new Date(T0 + 24 * H), new Date(T0 + 36 * H)).lc;
  const doc = new DonationRequest({ seekerId: oid(), donorId: oid(), requestedBloodType: "O+", seekerName: "Ali", seekerPhone: "0300", seekerLocation: { province: "Punjab", city: "Lahore", addressLine: "1" }, engine: "v2", v2OpenPair: "a:b", lc });
  assert.equal(doc.validateSync(), undefined);
  assert.equal(doc.lc.cd.getTime(), cd.getTime());
  assert.equal(doc.lc.frozenFrom.kind, "post_accept");
  assert.equal(doc.lc.label, "frozen_campaign");
  const req = new BloodRequest({ seekerId: oid(), method: "streak", bloodGroup: "O+", unitsTotal: 3, validity: { hours: null, unlimited: false }, campaign: { status: "active", cd, nextAt: cd } });
  assert.equal(req.validateSync(), undefined);
  assert.equal(req.campaign.status, "active");
});

test("unit history names each donor; an extension says which choose windows grow; removed Units keep their attempts", async () => {
  const { w, id, ds, cardOf } = await streak({ units: 3, date: "2026-01-06" }); // CD = 7 Jan 00:00 PKT, 39h away
  const card = cardOf(ds[0]._id);
  await must(act(w, ds[1].userId, cardOf(ds[1]._id)._id, "accept"));
  let c = await camp(w, id);
  assert.deepEqual(c.units.map((u) => u.windowCapped), [false, false, false]); // 24h still fit
  assert.equal(c.units[0].attempts[0].donorName, ds[0].fullName);
  w.clock.now = T0 + 20 * H;
  await must(act(w, ds[0].userId, card._id, "accept")); // 19h to the CD
  c = await camp(w, id);
  assert.deepEqual(c.units.map((u) => u.windowCapped), [true, false, false]);
  await must(campAct(w, id, "adjust_units", { remove: [c.units[2].id] }));
  c = await camp(w, id);
  assert.equal(c.unitsTotal, 2);
  assert.deepEqual(c.removedUnits.map((u) => u.attempts.map((a) => [a.donorName, a.final.status])), [[[ds[2].fullName, FINAL.CANCELLED_BY_SEEKER]]]);
  await must(campAct(w, id, "end_campaign"));
  assert.equal((await camp(w, id)).endedBy, "seeker");
});
