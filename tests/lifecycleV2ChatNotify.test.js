// Phase 1, Step 7: chat and call access for both engines (TB-2), the notification
// matrix (one In-App per event and recipient, Push to the matrix recipients) and
// the reminders REM-A1, A2, REM-T2, REM-T3, D-9 and Eligible again, sent once by
// the worker. In-memory repository and a fake clock.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { chatAccess } = require("../services/requestLifecycle/chatAccess");
const { plan, EVENTS } = require("../services/requestLifecycle/notifications");
const { createLifecycleWorker } = require("../services/requestLifecycle/worker");
const { createCallAuth } = require("../services/callAuthService");
const { CHAT_READABLE } = require("../services/requestLifecycle/earlierRequests");
const { makeWorld, H } = require("./helpers/lifecycleWorld");

const act = (w, userId, cardId, action, body) => w.svc.act({ userId, cardId, action, body });
const stored = (w, id) => w.db.cards.find((c) => c._id === id);
async function must(p) {
  const r = await p;
  assert.equal(r.ok, true, `${r.code} ${r.reason || ""}`);
  return r;
}
const quiet = { log() {}, error() {} };
const workerFor = (w) => createLifecycleWorker({ repo: w.repo, service: w.svc, clock: () => new Date(w.clock.now), log: quiet });
const notesOf = (w, event) => w.db.notes.filter((n) => n.eventKey.split(":")[2] === event);
const pushesOf = (w, event) => w.db.pushes.filter((p) => p.data && p.data.event === event);
const access = (w, id) => chatAccess(stored(w, id));

async function sent(w, validity = { hours: 72 }) {
  return must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+", validity } }));
}

// ------------------------------------------------------------------ chat access
test("chatAccess: a request made earlier can be read, never written", () => {
  for (const status of CHAT_READABLE) assert.deepEqual(chatAccess({ status }), { read: true, write: false }, status);
  for (const status of ["pending", "rejected", "expired", "cancelled_by_seeker"]) assert.deepEqual(chatAccess({ status }), { read: false, write: false }, status);
  assert.deepEqual(chatAccess(null), { read: false, write: false });
});

test("chatAccess v2: none while Pending, open from Accept to Donation Started, read-only once final (FD 5.3)", async () => {
  const w = makeWorld();
  const { card } = await sent(w);
  assert.deepEqual(access(w, card.id), { read: false, write: false });
  await must(act(w, w.donorUser, card.id, "accept"));
  assert.deepEqual(access(w, card.id), { read: true, write: true });
  await must(act(w, w.donorUser, card.id, "choose"));
  assert.deepEqual(access(w, card.id), { read: true, write: true });
  await must(act(w, w.seeker, card.id, "confirm_arrangement"));
  await must(act(w, w.donorUser, card.id, "donation_started"));
  assert.deepEqual(access(w, card.id), { read: true, write: true });
  await must(act(w, w.seeker, card.id, "mark_complete"));
  assert.deepEqual(access(w, card.id), { read: true, write: false });
});

test("chatAccess v2: no chat on a card held Donor Busy; a card that never reached Accept stays closed when it ends", async () => {
  const w = makeWorld();
  const seekerB = w.addSeeker("user-seekerB");
  const a = await sent(w);
  const b = await must(w.svc.createSimpleRequest({ seekerUserId: seekerB, body: { donorId: "donor1", bloodGroup: "O+" } }));
  await must(act(w, w.donorUser, a.card.id, "accept"));
  await must(act(w, w.donorUser, b.card.id, "accept"));
  await must(act(w, w.donorUser, a.card.id, "choose"));
  assert.deepEqual(access(w, b.card.id), { read: false, write: false });

  const w2 = makeWorld();
  const c = await sent(w2);
  await must(act(w2, w2.seeker, c.card.id, "cancel_request"));
  assert.deepEqual(access(w2, c.card.id), { read: false, write: false });
});

test("calls follow the chat: invite only while writable, join while readable (both engines)", async () => {
  const id = "a".repeat(24);
  let row;
  const DonationRequest = { findById: () => ({ select: () => ({ lean: async () => row }) }) };
  const Donor = { findById: () => ({ select: () => ({ lean: async () => ({ userId: "u-donor" }) }) }) };
  const auth = createCallAuth({ DonationRequest, Donor, cache: (_k, _t, fn) => fn() });
  const base = { seekerId: "u-seeker", donorId: "d1" };
  const invite = () => auth.canInvite({ requestId: id, callerId: "u-seeker", calleeId: "u-donor" });
  const join = () => auth.canJoinChat({ requestId: id, userId: "u-donor" });

  row = { ...base, engine: "v2", status: "lifecycle_v2", lc: { stage: "pending", final: { status: null }, holdReasons: [] } };
  assert.equal((await invite()).reason, "request_not_open");
  assert.equal(await join(), false);
  row = { ...base, engine: "v2", status: "lifecycle_v2", lc: { stage: "accepted", acceptedAt: new Date(), final: { status: null }, holdReasons: [] } };
  assert.equal((await invite()).ok, true);
  assert.equal(await join(), true);
  row = { ...base, engine: "v2", status: "lifecycle_v2", lc: { stage: "accepted", acceptedAt: new Date(), final: { status: "completed" }, holdReasons: [] } };
  assert.equal((await invite()).reason, "request_not_open");
  assert.equal(await join(), true);

  // made before this lifecycle: the conversation can be read, no new calls
  row = { ...base, status: "accepted" };
  assert.equal((await invite()).reason, "request_not_open");
  assert.equal(await join(), true);
});

// ------------------------------------------------------------------ notification matrix
test("matrix: every event has a text for each In-App recipient; prompts address one party", () => {
  for (const [event, spec] of Object.entries(EVENTS)) {
    const p = plan(event, { effectTo: spec.addressed ? "donor" : null });
    if (spec.addressed && !spec.text.donor) continue;
    assert.ok(p.inApp.length > 0, event);
    for (const n of p.inApp) assert.ok(n.title && n.message, `${event} ${n.role}`);
    for (const r of p.push) assert.ok((spec.inApp || ["seeker", "donor"]).includes(r), `${event} push ${r}`);
    // no names, phones or addresses in texts
    for (const n of p.inApp) assert.doesNotMatch(n.message, /\d{4}-\d{7}/);
  }
  assert.deepEqual(plan("selection_cancelled").push, []);
  assert.deepEqual(plan("eligible_again").inApp.map((n) => n.role), ["donor"]);
  assert.deepEqual(plan("eligible_again").push, []);
  assert.deepEqual(plan("rem_t3").push.sort(), ["donor", "seeker"]);
  assert.deepEqual(plan("accepted", { inAppOnly: true }).push, []);
  assert.equal(plan("no_such_event"), null);
});

test("lifecycle events: In-App once to both parties, Push only to the matrix recipients", async () => {
  const w = makeWorld();
  const { card } = await sent(w);
  assert.deepEqual(notesOf(w, "request_received").map((n) => n.userId).sort(), [w.donorUser, w.seeker].sort());
  assert.deepEqual(pushesOf(w, "request_received").map((p) => p.userId), [w.donorUser]);

  await must(act(w, w.donorUser, card.id, "accept"));
  assert.equal(notesOf(w, "accepted").length, 2);
  assert.deepEqual(pushesOf(w, "accepted").map((p) => p.userId), [w.seeker]);

  // the live In-App event carries the stored row's id for the inbox
  for (const e of w.db.emits) assert.ok(e._id && e.title && e.isRead === false && e.data.cardId);
  assert.equal(w.db.emits.length, w.db.notes.length);
  // one In-App row per event and recipient
  const keys = w.db.notes.map((x) => `${x.userId}|${x.eventKey}`);
  assert.equal(new Set(keys).size, keys.length);

  await must(act(w, w.donorUser, card.id, "choose"));
  await must(act(w, w.donorUser, card.id, "cancel_selection"));
  assert.equal(notesOf(w, "selection_cancelled").length, 2);
  assert.equal(pushesOf(w, "selection_cancelled").length, 0, "Cancel Selection is In-App only (Q-NOT-20)");

  // push payload holds identifiers only and routes to the card
  for (const p of w.db.pushes) {
    assert.equal(p.data.engine, "v2");
    assert.ok(p.data.cardId);
    assert.ok(!JSON.stringify(p.data).includes("0300-1111111"));
  }
});

test("Arrangement Confirmed pushes both parties", async () => {
  const w = makeWorld();
  const { card } = await sent(w);
  await must(act(w, w.donorUser, card.id, "accept"));
  await must(act(w, w.donorUser, card.id, "choose"));
  await must(act(w, w.seeker, card.id, "confirm_arrangement"));
  assert.deepEqual(pushesOf(w, "arrangement_confirmed").map((p) => p.userId).sort(), [w.donorUser, w.seeker].sort());
});

// ------------------------------------------------------------------ reminders
test("REM-A1: the donor is reminded once at the midpoint of the choose window", async () => {
  const w = makeWorld();
  const { card } = await sent(w);
  await must(act(w, w.donorUser, card.id, "accept"));
  const lc = stored(w, card.id).lc;
  const mid = (new Date(lc.deadline.startedAt).getTime() + new Date(lc.deadline.at).getTime()) / 2;
  assert.equal(new Date(lc.nextReminderAt).getTime(), mid);
  const worker = workerFor(w);
  w.clock.now = mid - 1000;
  await worker.tick();
  assert.equal(notesOf(w, "rem_a1").length, 0);
  w.clock.now = mid;
  await worker.tick();
  await worker.tick();
  assert.deepEqual(notesOf(w, "rem_a1").map((n) => n.userId), [w.donorUser]);
  assert.deepEqual(pushesOf(w, "rem_a1").map((p) => p.userId), [w.donorUser]);
  assert.equal(stored(w, card.id).lc.nextReminderAt, null);
});

test("A2: the seeker is reminded after 6 active hours of the keep window", async () => {
  const w = makeWorld();
  const { card } = await sent(w);
  await must(act(w, w.donorUser, card.id, "accept"));
  const worker = workerFor(w);
  // run the post-accept window out so A2 opens
  w.clock.now = new Date(stored(w, card.id).lc.deadline.at).getTime();
  await worker.tick();
  const lc = stored(w, card.id).lc;
  assert.equal(lc.deadline.kind, "a2");
  w.clock.now = new Date(lc.deadline.startedAt).getTime() + 6 * H;
  await worker.tick();
  assert.deepEqual(notesOf(w, "rem_a2").map((n) => n.userId), [w.seeker]);
});

test("REM-T2: the seeker is reminded 3h before the confirmation deadline", async () => {
  const w = makeWorld();
  const { card } = await sent(w);
  await must(act(w, w.donorUser, card.id, "accept"));
  await must(act(w, w.donorUser, card.id, "choose"));
  const lc = stored(w, card.id).lc;
  assert.equal(lc.deadline.kind, "t2");
  const end = new Date(lc.deadline.at).getTime();
  assert.equal(new Date(lc.nextReminderAt).getTime(), end - 3 * H);
  w.clock.now = end - 3 * H;
  await workerFor(w).tick();
  assert.deepEqual(notesOf(w, "rem_t2").map((n) => n.userId), [w.seeker]);
  assert.equal(notesOf(w, "confirmation_time_ended").length, 0);
});

test("REM-T3: both parties are reminded 6h before the start deadline, and again after Extend Start Time", async () => {
  const w = makeWorld();
  const { card } = await sent(w);
  await must(act(w, w.donorUser, card.id, "accept"));
  await must(act(w, w.donorUser, card.id, "choose"));
  await must(act(w, w.seeker, card.id, "confirm_arrangement"));
  let lc = stored(w, card.id).lc;
  assert.equal(lc.deadline.kind, "t3");
  const end = new Date(lc.deadline.at).getTime();
  w.clock.now = end - 6 * H;
  const worker = workerFor(w);
  await worker.tick();
  assert.deepEqual(notesOf(w, "rem_t3").map((n) => n.userId).sort(), [w.donorUser, w.seeker].sort());
  assert.equal(pushesOf(w, "rem_t3").length, 2);

  await must(act(w, w.seeker, card.id, "extend_start_time"));
  lc = stored(w, card.id).lc;
  const end2 = new Date(lc.deadline.at).getTime();
  assert.ok(end2 > end);
  w.clock.now = end2 - 6 * H;
  await worker.tick();
  assert.equal(notesOf(w, "rem_t3").length, 4, "re-armed once for the new deadline");
});

test("D-9: the seeker is reminded 24h after Donation Started; Eligible again reaches the donor after 90 days, In-App only", async () => {
  const w = makeWorld();
  const { card } = await sent(w);
  await must(act(w, w.donorUser, card.id, "accept"));
  await must(act(w, w.donorUser, card.id, "choose"));
  await must(act(w, w.seeker, card.id, "confirm_arrangement"));
  await must(act(w, w.donorUser, card.id, "donation_started"));
  const started = new Date(stored(w, card.id).lc.deadline.startedAt).getTime();
  const worker = workerFor(w);
  w.clock.now = started + 24 * H;
  await worker.tick();
  assert.deepEqual(notesOf(w, "rem_d9").map((n) => n.userId), [w.seeker]);

  await must(act(w, w.seeker, card.id, "mark_complete"));
  const lc = stored(w, card.id).lc;
  assert.ok(lc.eligibleAgainAt);
  assert.equal(new Date(lc.nextReminderAt).getTime(), new Date(lc.eligibleAgainAt).getTime());
  w.clock.now = new Date(lc.eligibleAgainAt).getTime();
  await worker.tick();
  await worker.tick();
  assert.deepEqual(notesOf(w, "eligible_again").map((n) => n.userId), [w.donorUser]);
  assert.equal(pushesOf(w, "eligible_again").length, 0);
  assert.equal(stored(w, card.id).lc.nextReminderAt, null);
});

test("a reminder is not sent once its window has ended or the card moved on", async () => {
  const w = makeWorld();
  const { card } = await sent(w);
  await must(act(w, w.donorUser, card.id, "accept"));
  await must(act(w, w.seeker, card.id, "no_longer_need"));
  w.advance(48);
  await workerFor(w).tick();
  assert.equal(notesOf(w, "rem_a1").length, 0);
});
