// Phase 1, Step 4: Choose the Seeker, the Commitment Lock, holds (Donor Busy, Unit
// Being Arranged), reactivation, Release / Release All, Cancel Selection, No Longer
// Need, Add / Find Another Donor on the same Unit, and the system endings Unit
// Filled / Donor Donated Elsewhere. In-memory repository and a fake clock.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { FINAL, STAGE, HOLD } = require("../services/requestLifecycle/statuses");
const { makeWorld, T0, H } = require("./helpers/lifecycleWorld");

const create = (w, seeker, donorId) => w.svc.createSimpleRequest({ seekerUserId: seeker, body: { donorId, bloodGroup: "O+", validity: { hours: 72 } } });
const act = (w, userId, cardId, action, body) => w.svc.act({ userId, cardId, action, body });
const stored = (w, id) => w.db.cards.find((c) => c._id === id);
const names = (card) => card.allowedActions.map((a) => a.action);
async function must(p) {
  const r = await p;
  assert.equal(r.ok, true, `${r.code} ${r.reason || ""}`);
  return r;
}

// One donor (donor1) with requests from two seekers, both accepted.
async function donorWithTwoSeekers() {
  const w = makeWorld();
  const seekerB = w.addSeeker("user-seekerB");
  const a = (await must(create(w, w.seeker, "donor1"))).card;
  const b = (await must(create(w, seekerB, "donor1"))).card;
  await must(act(w, w.donorUser, a.id, "accept"));
  await must(act(w, w.donorUser, b.id, "accept"));
  return { w, a, b, seekerB };
}

// One seeker's Simple request with two candidate donors on the same Unit, both accepted.
async function unitWithTwoCandidates() {
  const w = makeWorld();
  const d2 = w.addDonor(2);
  const first = await must(create(w, w.seeker, "donor1"));
  const second = await must(w.svc.addDonor({ seekerUserId: w.seeker, requestId: first.request.id, body: { donorId: d2._id } }));
  await must(act(w, w.donorUser, first.card.id, "accept"));
  await must(act(w, d2.userId, second.card.id, "accept"));
  return { w, d2, request: first.request, c1: first.card, c2: second.card };
}

test("Choose the Seeker: Seeker Selected, Lock taken, Unit claimed, seeker notified", async () => {
  const { w, a } = await donorWithTwoSeekers();
  const r = await must(act(w, w.donorUser, a.id, "choose"));
  assert.equal(r.card.stage, STAGE.SEEKER_SELECTED);
  assert.equal(r.card.deadline.kind, "t2");
  assert.equal(w.db.donors[0].commitmentCardId, a.id);
  const unit = w.db.units.find((u) => u._id === a.unitId);
  assert.deepEqual([unit.state, unit.committedCardId], ["in_progress", a.id]);
  assert.ok(w.db.notes.some((n) => n.userId === w.seeker && n.eventKey.includes(":seeker_selected:")));
});

test("T-09 Donor Busy: the donor's other cards go On Hold, their seekers are told once", async () => {
  const { w, a, b, seekerB } = await donorWithTwoSeekers();
  await must(act(w, w.donorUser, a.id, "choose"));
  const other = stored(w, b.id);
  assert.deepEqual(other.lc.holdReasons, [HOLD.DONOR_BUSY]);
  assert.equal(other.lc.nextDeadlineAt, null); // countdown paused
  assert.ok(other.lc.deadline.pausedRemainingMs > 0);
  const toB = w.db.notes.filter((n) => n.userId === seekerB && n.eventKey.includes(":on_hold:"));
  assert.equal(toB.length, 1);
  // seeker B: No Longer Need This Donor is the primary; donor: Release only (D-59)
  const seekerView = (await w.svc.getCard({ userId: seekerB, cardId: b.id })).card;
  assert.deepEqual(names(seekerView), ["no_longer_need"]);
  assert.equal(seekerView.chatState, "none");
  const donorView = (await w.svc.getCard({ userId: w.donorUser, cardId: b.id })).card;
  assert.deepEqual(names(donorView), ["release"]);
  assert.equal(donorView.deadline, null);
});

test("Lock: a committed donor gets no new requests from anyone (D-22, TB-3)", async () => {
  const { w, a } = await donorWithTwoSeekers();
  await must(act(w, w.donorUser, a.id, "choose"));
  const seekerC = w.addSeeker("user-seekerC");
  const r = await create(w, seekerC, "donor1");
  assert.equal(r.code, "DONOR_COMMITTED");
});

test("Lock race: a donor can hold only one Lock; the loser is refused and nothing moves", async () => {
  const { w, a, b } = await donorWithTwoSeekers();
  // Simulate the other choose winning between the read and the claim.
  w.db.donors[0].commitmentCardId = "someone-else";
  const r = await act(w, w.donorUser, a.id, "choose");
  assert.equal(r.code, "REQUEST_CHANGED");
  assert.equal(r.reason, "DONOR_COMMITTED");
  assert.equal(stored(w, a.id).lc.stage, STAGE.ACCEPTED);
  assert.deepEqual(stored(w, b.id).lc.holdReasons, []);
  assert.equal(w.db.units.find((u) => u._id === a.unitId).state, "open");
});

test("Lost compare-and-set after the claims: Lock and Unit are given back", async () => {
  const { w, a } = await donorWithTwoSeekers();
  w.repo.loseNextCas = true;
  const r = await act(w, w.donorUser, a.id, "choose");
  assert.equal(r.code, "REQUEST_CHANGED");
  assert.equal(w.db.donors[0].commitmentCardId, null);
  assert.equal(w.db.units.find((u) => u._id === a.unitId).state, "open");
});

test("T-10 Unit Being Arranged: the Unit's other candidates go On Hold; only one past Choose", async () => {
  const { w, d2, c1, c2 } = await unitWithTwoCandidates();
  await must(act(w, w.donorUser, c1.id, "choose"));
  assert.deepEqual(stored(w, c2.id).lc.holdReasons, [HOLD.UNIT_BEING_ARRANGED]);
  // the held candidate keeps Can't Help Now and chat, no Release, no Choose (K.2)
  const v = (await w.svc.getCard({ userId: d2.userId, cardId: c2.id })).card;
  assert.deepEqual(names(v), ["cant_help_now"]);
  assert.equal(v.chatState, "open");
  // the donor of the held card was told
  assert.ok(w.db.notes.some((n) => n.userId === d2.userId && n.eventKey.includes(":on_hold:")));
});

test("Unit claim race: a second candidate cannot get past Choose", async () => {
  const { w, d2, c1, c2 } = await unitWithTwoCandidates();
  // c1's Choose claimed the Unit, but c2's donor acts on a stale screen before the hold lands
  w.db.units[0].committedCardId = c1.id;
  w.db.units[0].state = "in_progress";
  const r = await act(w, d2.userId, c2.id, "choose");
  assert.equal(r.reason, "UNIT_BEING_ARRANGED");
  assert.equal(w.db.donors.find((d) => d._id === d2._id).commitmentCardId, null); // Lock given back
});

test("T-21 Cancel Selection: back to Accepted, Lock ends, holds reactivate with at least 12h", async () => {
  const { w, a, b } = await donorWithTwoSeekers();
  await must(act(w, w.donorUser, a.id, "choose"));
  w.advance(5);
  const r = await must(act(w, w.donorUser, a.id, "cancel_selection"));
  assert.equal(r.card.stage, STAGE.ACCEPTED);
  assert.equal(w.db.donors[0].commitmentCardId, null);
  assert.equal(w.db.units.find((u) => u._id === a.unitId).state, "open");
  const other = stored(w, b.id);
  assert.deepEqual(other.lc.holdReasons, []);
  const left = new Date(other.lc.deadline.at).getTime() - w.clock.now;
  assert.ok(left >= 12 * H, "resume keeps at least 12h");
  // both parties of the reactivated card are told
  assert.ok(w.db.notes.some((n) => n.eventKey.startsWith(`v2:${b.id}:active_again`)));
  // and the donor can be requested again
  assert.equal((await create(w, w.addSeeker("user-seekerD"), "donor1")).ok, true);
});

test("T-12 Release and Release All: only Donor Busy cards, final, no block", async () => {
  const w = makeWorld();
  const seekers = ["user-s2", "user-s3", "user-s4"].map((s) => w.addSeeker(s));
  const main = (await must(create(w, w.seeker, "donor1"))).card;
  const others = [];
  for (const s of seekers) others.push((await must(create(w, s, "donor1"))).card);
  await must(act(w, w.donorUser, main.id, "accept"));
  await must(act(w, w.donorUser, others[0].id, "accept"));
  await must(act(w, w.donorUser, main.id, "choose"));
  // one Release
  const one = await must(act(w, w.donorUser, others[0].id, "release"));
  assert.equal(one.card.final.status, FINAL.RELEASED);
  assert.deepEqual(one.next, ["find_another_donor"]);
  // Release All covers the rest of the Donor Busy cards, not the committed one
  const all = await must(w.svc.releaseAll({ userId: w.donorUser }));
  assert.deepEqual(all.released.sort(), [others[1].id, others[2].id].sort());
  assert.equal(stored(w, main.id).lc.stage, STAGE.SEEKER_SELECTED);
  assert.equal(w.db.donors[0].commitmentCardId, main.id); // Release has no effect on the Lock
});

test("Release vs Cancel race: the first final event wins, the second is refused", async () => {
  const { w, a, b, seekerB } = await donorWithTwoSeekers();
  await must(act(w, w.donorUser, a.id, "choose"));
  const version = stored(w, b.id).lc.version;
  await must(act(w, seekerB, b.id, "no_longer_need", { version }));
  const late = await act(w, w.donorUser, b.id, "release", { version });
  assert.equal(late.code, "REQUEST_CHANGED");
  assert.equal(stored(w, b.id).lc.final.status, FINAL.ENDED_BY_SEEKER);
  assert.equal(late.card.final.status, FINAL.ENDED_BY_SEEKER); // the live state comes back
});

test("T-16 No Longer Need This Donor: Ended by Seeker, donor told", async () => {
  const { w, a } = await donorWithTwoSeekers();
  const r = await must(act(w, w.seeker, a.id, "no_longer_need"));
  assert.equal(r.card.final.status, FINAL.ENDED_BY_SEEKER);
  assert.ok(w.db.notes.some((n) => n.userId === w.donorUser && n.eventKey.includes(":ended_by_seeker:")));
});

test("Add Another Donor for This Unit: same Unit, own card; born On Hold while the Unit is arranged", async () => {
  const { w, request, c1 } = await unitWithTwoCandidates();
  assert.equal(w.db.units.length, 1);
  assert.equal(w.db.units[0].attemptCardIds.length, 2);
  await must(act(w, w.donorUser, c1.id, "choose"));
  const d3 = w.addDonor(3);
  const r = await must(w.svc.addDonor({ seekerUserId: w.seeker, requestId: request.id, body: { donorId: d3._id } }));
  assert.equal(r.card.unitId, c1.unitId);
  assert.deepEqual(r.card.holdReasons, [HOLD.UNIT_BEING_ARRANGED]);
  assert.equal(r.card.deadline, null); // paused from the start
  // the usual send rules apply
  assert.equal((await w.svc.addDonor({ seekerUserId: w.seeker, requestId: request.id, body: { donorId: d3._id } })).code, "ALREADY_REQUESTED");
  assert.equal((await w.svc.addDonor({ seekerUserId: "user-donor2", requestId: request.id, body: { donorId: d3._id } })).status, 404);
});

test("Find Another Donor after a card ends: a new attempt on the same open Unit", async () => {
  const w = makeWorld();
  const d2 = w.addDonor(2);
  const first = await must(create(w, w.seeker, "donor1"));
  await must(act(w, w.donorUser, first.card.id, "cant_help_now"));
  const again = await must(w.svc.addDonor({ seekerUserId: w.seeker, requestId: first.request.id, body: { donorId: d2._id } }));
  assert.equal(again.card.unitId, first.card.unitId);
  assert.deepEqual(again.card.holdReasons, []);
  assert.equal(w.db.units[0].attemptCardIds.length, 2); // history keeps both attempts
});

test("Unit Filled and Donor Donated Elsewhere end the right cards (T-13)", async () => {
  const { w, d2, request, c1, c2 } = await unitWithTwoCandidates();
  // donor1 also has another seeker's card that will be held Donor Busy
  const seekerB = w.addSeeker("user-seekerB");
  const other = (await must(create(w, seekerB, "donor1"))).card;
  await must(act(w, w.donorUser, c1.id, "choose"));
  const saved = stored(w, c1.id);
  // The Mark as Complete effects (served in Step 5) applied directly:
  const sm = require("../services/requestLifecycle/stateMachine");
  const done = sm.applyAction(
    { ...saved.lc, stage: STAGE.DONATION_STARTED, donationStartedAt: new Date(T0), deadline: { kind: "d9", at: new Date(T0 + 72 * H) } },
    "seeker",
    "mark_complete",
    new Date(w.clock.now),
  );
  assert.equal(done.ok, true);
  const kinds = done.effects.map((e) => e.kind);
  assert.deepEqual(kinds.slice(2, 5), ["end_donor_held_cards", "end_unit_candidates", "unit_filled"]);
  // Through the service's effect runner:
  const hints = await w.svc.__applyEffectsForTest({ ...saved, lc: done.lc }, done.effects);
  assert.deepEqual(hints, []);
  assert.equal(stored(w, c2.id).lc.final.status, FINAL.UNIT_FILLED);
  assert.equal(stored(w, other.id).lc.final.status, FINAL.DONOR_DONATED_ELSEWHERE);
  assert.equal(w.db.units[0].state, "filled");
  assert.equal(w.db.donors[0].commitmentCardId, null);
  // a filled Unit takes no new donors
  assert.equal((await w.svc.addDonor({ seekerUserId: w.seeker, requestId: request.id, body: { donorId: w.addDonor(4)._id } })).code, "UNIT_CLOSED");
  void d2;
});

test("system changes to other cards are recorded in history once", async () => {
  const { w, a, b } = await donorWithTwoSeekers();
  await must(act(w, w.donorUser, a.id, "choose"));
  const holdEvents = w.db.events.filter((e) => e.requestId === b.id && e.type === "v2_hold_donor_busy");
  assert.equal(holdEvents.length, 1);
  assert.equal(holdEvents[0].actorRole, "system");
});

test("held card view: 'Committed Elsewhere' for the seeker and the time kept while paused", async () => {
  const { w, a, b, seekerB } = await donorWithTwoSeekers();
  await must(act(w, w.donorUser, a.id, "choose"));
  const seekerView = (await w.svc.getCard({ userId: seekerB, cardId: b.id })).card;
  assert.equal(seekerView.label, "committed_elsewhere");
  assert.ok(seekerView.paused.remainingMs > 0);
  const donorView = (await w.svc.getCard({ userId: w.donorUser, cardId: b.id })).card;
  assert.equal(donorView.label, null);
  assert.equal((await w.svc.getCard({ userId: w.seeker, cardId: a.id })).card.paused, null);
});

// ------------------------------------------------------------------ races and interrupted runs
test("a request sent in the moment the donor commits elsewhere starts On Hold", async () => {
  const { w, a } = await donorWithTwoSeekers();
  const seekerC = w.addSeeker("user-seekerC");
  // The donor chooses after the send was allowed and before the card is stored
  const original = w.repo.createCard;
  w.repo.createCard = async (...args) => {
    w.repo.createCard = original;
    await must(act(w, w.donorUser, a.id, "choose"));
    return original(...args);
  };
  const r = await must(create(w, seekerC, "donor1"));
  assert.deepEqual(r.card.holdReasons, [HOLD.DONOR_BUSY]);
  await must(act(w, w.donorUser, a.id, "cancel_selection"));
  assert.deepEqual(stored(w, r.card.id).lc.holdReasons, []);
});

test("a stopped server never leaves a donor locked or a card On Hold for nothing", async () => {
  const { w, a, b } = await donorWithTwoSeekers();
  await must(act(w, w.donorUser, a.id, "choose"));
  // The card ended, but the server stopped before the Lock and the holds were released
  const card = stored(w, a.id);
  card.lc = JSON.parse(JSON.stringify(require("../services/requestLifecycle/stateMachine").applyAction(card.lc, "seeker", "cancel_arrangement", new Date(w.clock.now)).lc));
  w.advance(1);
  assert.ok((await w.svc.repairInterrupted()) >= 1);
  assert.equal(w.db.donors[0].commitmentCardId, null);
  assert.equal(w.db.units.find((u) => u._id === card.lc.unitId).state, "open");
  assert.deepEqual(stored(w, b.id).lc.holdReasons, []);
  assert.equal(await w.svc.repairInterrupted(), 0, "a second pass changes nothing");
});

test("a donation completed when the server stopped still counts: 90 days, held cards end", async () => {
  const { w, a, b } = await donorWithTwoSeekers();
  for (const [who, action] of [[w.donorUser, "choose"], [w.seeker, "confirm_arrangement"], [w.donorUser, "donation_started"]]) await must(act(w, who, a.id, action));
  assert.equal(await w.svc.repairInterrupted(), 0, "a running commitment is not touched");
  const card = stored(w, a.id);
  card.lc = JSON.parse(JSON.stringify(require("../services/requestLifecycle/stateMachine").applyAction(card.lc, "seeker", "mark_complete", new Date(w.clock.now)).lc));
  await w.svc.repairInterrupted();
  const d = w.db.donors[0];
  assert.equal(d.commitmentCardId, null);
  assert.ok(new Date(d.nextAvailableDate) > new Date(w.clock.now + 80 * 24 * H));
  assert.equal(w.db.donationLogs.length, 1);
  assert.equal(stored(w, b.id).lc.final.status, FINAL.DONOR_DONATED_ELSEWHERE);
  assert.equal(w.db.units.find((u) => u._id === card.lc.unitId).state, "filled");
});
