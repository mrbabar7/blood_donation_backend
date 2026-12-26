// Phase 1, Step 5: Confirm Arrangement (contact revealed), Cancel Arrangement / Can't
// Proceed, Donation Started, Extend Start Time, Remind Seeker, Needs Attention entry
// (D-9), Mark as Complete with 90-day eligibility, and contact privacy at every
// stage. In-memory repository and a fake clock.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { FINAL, STAGE, HOLD } = require("../services/requestLifecycle/statuses");
const { makeWorld, T0, H } = require("./helpers/lifecycleWorld");

const act = (w, userId, cardId, action, body) => w.svc.act({ userId, cardId, action, body });
const stored = (w, id) => w.db.cards.find((c) => c._id === id);
const names = (card) => card.allowedActions.map((a) => a.action);
async function must(p) {
  const r = await p;
  assert.equal(r.ok, true, `${r.code} ${r.reason || ""}`);
  return r;
}

// donor1 chosen by the main seeker; another seeker's card held Donor Busy; a second
// candidate on the same Unit held Unit Being Arranged.
async function selectedWorld({ validity = { hours: 72 } } = {}) {
  const w = makeWorld();
  const d2 = w.addDonor(2);
  const seekerB = w.addSeeker("user-seekerB");
  const main = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+", validity } }));
  const cand = await must(w.svc.addDonor({ seekerUserId: w.seeker, requestId: main.request.id, body: { donorId: d2._id } }));
  const other = await must(w.svc.createSimpleRequest({ seekerUserId: seekerB, body: { donorId: "donor1", bloodGroup: "O+" } }));
  await must(act(w, w.donorUser, main.card.id, "accept"));
  await must(act(w, d2.userId, cand.card.id, "accept"));
  await must(act(w, w.donorUser, main.card.id, "choose"));
  return { w, d2, seekerB, id: main.card.id, candId: cand.card.id, otherId: other.card.id, requestId: main.request.id };
}
async function confirmedWorld(opts) {
  const x = await selectedWorld(opts);
  x.w.advance(1);
  await must(act(x.w, x.w.seeker, x.id, "confirm_arrangement"));
  return x;
}
async function startedWorld(opts) {
  const x = await confirmedWorld(opts);
  x.w.advance(1);
  await must(act(x.w, x.w.donorUser, x.id, "donation_started"));
  return x;
}

test("privacy: the address is shown from Arrangement Confirmed, a phone number never (Q-DISC-2)", async () => {
  const { w, id } = await selectedWorld();
  const noPhones = async (when) => {
    for (const user of [w.seeker, w.donorUser]) {
      const views = [(await w.svc.getCard({ userId: user, cardId: id })).card, await w.svc.home({ userId: user, role: user === w.seeker ? "seeker" : "donor" })];
      assert.doesNotMatch(JSON.stringify(views), /"phone"|mobileNumber|seekerPhone|03\d\d-\d{7}/, `${when} ${user}`);
    }
  };
  await noPhones("seeker selected");
  assert.equal((await w.svc.getCard({ userId: w.donorUser, cardId: id })).card.location.addressLine, "");
  w.advance(1);
  const r = await must(act(w, w.seeker, id, "confirm_arrangement"));
  assert.equal(r.card.stage, STAGE.ARRANGEMENT_CONFIRMED);
  assert.ok(stored(w, id).contactRevealedAt);
  const donorView = (await w.svc.getCard({ userId: w.donorUser, cardId: id })).card;
  assert.equal(donorView.location.addressLine, "12 Mall Road");
  await noPhones("confirmed");
  await must(act(w, w.donorUser, id, "donation_started"));
  await noPhones("donation started");
  await must(act(w, w.seeker, id, "mark_complete"));
  await noPhones("completed");
  // both parties told
  assert.equal(w.db.notes.filter((n) => n.eventKey.startsWith(`v2:${id}:arrangement_confirmed`)).length, 2);
});

test("T-20: T3 deadline Simple = max(T1, C+24h); the actions per role", async () => {
  const { w, id } = await confirmedWorld();
  const seekerView = (await w.svc.getCard({ userId: w.seeker, cardId: id })).card;
  assert.equal(seekerView.deadline.kind, "t3");
  // T1 = 72h after send; confirmed at 1h -> max(72h, 25h) = 72h
  assert.equal(new Date(seekerView.deadline.at).getTime(), T0 + 72 * H);
  assert.deepEqual(names(seekerView), ["cancel_arrangement", "extend_start_time"]);
  assert.equal(seekerView.t3ExtensionsLeft, 2);
  const donorView = (await w.svc.getCard({ userId: w.donorUser, cardId: id })).card;
  assert.deepEqual(names(donorView), ["donation_started", "cant_proceed"]);
});

test("T-25 Extend Start Time: +24h, twice, then disabled with a reason", async () => {
  const { w, id } = await confirmedWorld();
  const before = new Date(stored(w, id).lc.deadline.at).getTime();
  await must(act(w, w.seeker, id, "extend_start_time"));
  assert.equal(new Date(stored(w, id).lc.deadline.at).getTime(), before + 24 * H);
  await must(act(w, w.seeker, id, "extend_start_time"));
  const third = await act(w, w.seeker, id, "extend_start_time");
  assert.equal(third.code, "ACTION_DISABLED");
  assert.equal(third.reason, "MAX_EXTENSIONS");
  assert.equal(third.card.t3ExtensionsLeft, 0);
});

for (const [label, stage, role, action] of [
  ["Cancel Arrangement at Seeker Selected", "selected", "seeker", "cancel_arrangement"],
  ["Cancel Arrangement at Arrangement Confirmed", "confirmed", "seeker", "cancel_arrangement"],
  ["Can't Proceed at Arrangement Confirmed", "confirmed", "donor", "cant_proceed"],
]) {
  test(`T-22 ${label}: Arrangement Cancelled, Lock ends, Unit reopens, holds reactivate, no block`, async () => {
    const x = stage === "selected" ? await selectedWorld() : await confirmedWorld();
    const { w } = x;
    const user = role === "seeker" ? w.seeker : w.donorUser;
    const r = await must(act(w, user, x.id, action));
    assert.equal(r.card.final.status, FINAL.ARRANGEMENT_CANCELLED);
    assert.equal(r.card.chatState, "read_only");
    assert.equal(w.db.donors[0].commitmentCardId, null);
    assert.equal(w.db.units[0].state, "open");
    assert.deepEqual(stored(w, x.otherId).lc.holdReasons, []);
    assert.deepEqual(stored(w, x.candId).lc.holdReasons, []);
    // the other party is told
    const otherUser = role === "seeker" ? w.donorUser : w.seeker;
    assert.ok(w.db.notes.some((n) => n.userId === otherUser && n.eventKey.includes(`:${action}:`)));
    // no block: the seeker can request the same donor again
    assert.equal((await w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+" } })).ok, true);
  });
}

test("T-24 Donation Started: D-9 clock; Remind Seeker from 24h, then every 12h", async () => {
  const { w, id } = await startedWorld();
  const v = (await w.svc.getCard({ userId: w.donorUser, cardId: id })).card;
  assert.equal(v.stage, STAGE.DONATION_STARTED);
  assert.equal(v.deadline.kind, "d9");
  assert.deepEqual(v.allowedActions.find((a) => a.action === "remind_seeker"), { action: "remind_seeker", enabled: false, reason: "TOO_EARLY" });
  assert.equal((await act(w, w.donorUser, id, "remind_seeker")).reason, "TOO_EARLY");
  w.advance(24);
  await must(act(w, w.donorUser, id, "remind_seeker"));
  assert.ok(w.db.notes.some((n) => n.userId === w.seeker && n.eventKey.includes(":remind_seeker:")));
  assert.equal((await act(w, w.donorUser, id, "remind_seeker")).reason, "RECENTLY_REMINDED");
  w.advance(12);
  await must(act(w, w.donorUser, id, "remind_seeker"));
  // FD 5.1: seeker Mark as Complete or Donation Didn't Happen
  assert.deepEqual(names((await w.svc.getCard({ userId: w.seeker, cardId: id })).card), ["mark_complete", "donation_didnt_happen"]);
});

test("T-27 Mark as Complete: Completed, 90 days Not Eligible, Lock ends, other cards end", async () => {
  const { w, id, candId, otherId } = await startedWorld();
  w.advance(2);
  const at = w.clock.now;
  const r = await must(act(w, w.seeker, id, "mark_complete"));
  assert.equal(r.card.final.status, FINAL.COMPLETED_SEEKER_CONFIRMED);
  assert.equal(r.card.chatState, "read_only");
  const donor = w.db.donors[0];
  assert.equal(donor.commitmentCardId, null);
  assert.equal(new Date(donor.nextAvailableDate).getTime(), at + 90 * 24 * H);
  assert.equal(donor.isAvailable, false);
  assert.equal(donor.livesSaved, 1);
  assert.equal(w.db.donationLogs.length, 1);
  assert.equal(stored(w, candId).lc.final.status, FINAL.UNIT_FILLED);
  assert.equal(stored(w, otherId).lc.final.status, FINAL.DONOR_DONATED_ELSEWHERE);
  assert.equal(w.db.units[0].state, "filled");
  // the donor is not requestable for 90 days
  const s = w.addSeeker("user-later");
  const refused = await w.svc.createSimpleRequest({ seekerUserId: s, body: { donorId: "donor1", bloodGroup: "O+" } });
  assert.equal(refused.code, "DONOR_RESTING");
  // a repeated tap changes nothing (first final event wins)
  assert.equal((await act(w, w.seeker, id, "mark_complete")).code, "REQUEST_CHANGED");
  assert.equal(w.db.donors[0].livesSaved, 1);
});

test("T-31 Needs Attention at 72h after Donation Started; the donor is asked to release held cards", async () => {
  const { w, id } = await startedWorld();
  w.advance(71);
  assert.deepEqual(await w.svc.runDueTrigger(id), { ok: true, trigger: null });
  w.advance(1);
  const r = await w.svc.runDueTrigger(id);
  assert.equal(r.trigger, "d9_lapse");
  assert.equal(stored(w, id).lc.stage, STAGE.NEEDS_ATTENTION);
  assert.equal(w.db.donors[0].commitmentCardId, id); // the Lock stays (FD 8)
  assert.ok(w.db.notes.some((n) => n.userId === w.donorUser && n.eventKey.includes(":release_prompt:")));
  const v = (await w.svc.getCard({ userId: w.seeker, cardId: id })).card;
  // Statements only (G.7)
  assert.deepEqual(names(v), ["mark_complete", "donation_didnt_happen"]);
  assert.equal(w.db.cases.length, 1);
  assert.equal(w.db.cases[0].reason, "no_outcome_72h");
  assert.equal(v.deadline, null);
  // a second run finds nothing due
  assert.equal((await w.svc.runDueTrigger(id)).trigger, null);
});

test("T-23 / T-26 timeouts through the trigger runner reopen the Unit and end the Lock", async () => {
  const sel = await selectedWorld();
  sel.w.advance(12);
  assert.equal((await sel.w.svc.runDueTrigger(sel.id)).trigger, "t2_lapse");
  assert.equal(stored(sel.w, sel.id).lc.final.status, FINAL.CONFIRMATION_TIME_ENDED);
  assert.equal(sel.w.db.donors[0].commitmentCardId, null);
  assert.deepEqual(stored(sel.w, sel.otherId).lc.holdReasons, []);

  const conf = await confirmedWorld({ validity: { hours: 24 } }); // T3 = max(T1, C+24h) = C+24h
  conf.w.advance(24);
  assert.equal((await conf.w.svc.runDueTrigger(conf.id)).trigger, "t3_lapse");
  assert.equal(stored(conf.w, conf.id).lc.final.status, FINAL.DONATION_NOT_STARTED);
  assert.equal(conf.w.db.units[0].state, "open");
});

test("the held candidate keeps its hold through confirmation and donation", async () => {
  const { w, candId } = await startedWorld();
  assert.deepEqual(stored(w, candId).lc.holdReasons, [HOLD.UNIT_BEING_ARRANGED]);
});

test("the availability alert check runs when a commitment ends, and only after the donor's rest is written (D-61)", async () => {
  const { createRequestLifecycleService } = require("../services/requestLifecycle/service");
  const w = makeWorld();
  const seen = [];
  const svc = createRequestLifecycleService({
    repo: w.repo,
    inApp: { recordOnce: async () => ({ created: false }) },
    onDonorChange: (donorId) => seen.push({ donorId: String(donorId), lock: w.db.donors[0].commitmentCardId, rest: !!w.db.donors[0].nextAvailableDate }),
    clock: () => new Date(w.clock.now),
  });
  const run = async (...steps) => {
    const r = await svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+" } });
    for (const [u, action] of steps) assert.equal((await svc.act({ userId: u === "d" ? w.donorUser : w.seeker, cardId: r.card.id, action, body: {} })).ok, true, action);
  };
  await run(["d", "accept"], ["d", "choose"], ["d", "cancel_selection"], ["s", "no_longer_need"]);
  assert.deepEqual(seen, [{ donorId: "donor1", lock: null, rest: false }]);
  seen.length = 0;
  // While the rest is being written the Lock is still held: never requestable in between
  const order = [];
  const { setDonorEligibility, releaseLock } = w.repo;
  w.repo.setDonorEligibility = async (...a) => { order.push("rest"); return setDonorEligibility(...a); };
  w.repo.releaseLock = async (...a) => { order.push("unlock"); return releaseLock(...a); };
  await run(["d", "accept"], ["d", "choose"], ["s", "confirm_arrangement"], ["d", "donation_started"], ["s", "mark_complete"]);
  assert.deepEqual(order, ["rest", "unlock"]);
  assert.deepEqual(seen, [{ donorId: "donor1", lock: null, rest: true }]);
});
