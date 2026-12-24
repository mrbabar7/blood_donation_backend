// Phase 1, Step 6: decision windows, A2, the 7-day lifetime, Unlimited check-ins and
// the one worker over lc.nextDeadlineAt. Fake-clock scenario scripts with the
// in-memory repository.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { FINAL, STAGE, LABEL, HOLD } = require("../services/requestLifecycle/statuses");
const { createLifecycleWorker } = require("../services/requestLifecycle/worker");
const { makeWorld, T0, H } = require("./helpers/lifecycleWorld");

const act = (w, userId, cardId, action, body) => w.svc.act({ userId, cardId, action, body });
const stored = (w, id) => w.db.cards.find((c) => c._id === id);
const names = (card) => card.allowedActions.map((a) => a.action);
async function must(p) {
  const r = await p;
  assert.equal(r.ok, true, `${r.code} ${r.reason || ""}`);
  return r;
}
const send = (w, validity = { hours: 24 }, seeker = w.seeker, donorId = "donor1") =>
  must(w.svc.createSimpleRequest({ seekerUserId: seeker, body: { donorId, bloodGroup: "O+", validity } }));
const quiet = { log() {}, error() {} };
const workerFor = (w, on = true, extra = {}) => createLifecycleWorker({ repo: w.repo, service: w.svc, isEnabled: async () => on, clock: () => new Date(w.clock.now), log: quiet, ...extra });

test("worker: after the switch goes off, requests that already exist keep their deadlines", async () => {
  const w = makeWorld();
  const { card } = await send(w);
  w.advance(24);
  assert.equal(await workerFor(w, false, { hasRequests: async () => w.db.requests.length > 0 }).tick(), 1);
  assert.equal(stored(w, card.id).lc.label, LABEL.WAITING_FOR_SEEKER_DECISION);
});

test("worker: does nothing while the switch is off", async () => {
  const w = makeWorld();
  const { card } = await send(w);
  w.advance(30);
  assert.equal(await workerFor(w, false).tick(), 0);
  assert.equal(stored(w, card.id).lc.label, null);
});

test("Pending: T1 lapse opens the 12h decision window; +24 hours returns to Pending (T-05, T-06)", async () => {
  const w = makeWorld();
  const { card } = await send(w);
  const worker = workerFor(w);
  w.advance(23);
  assert.equal(await worker.tick(), 0);
  w.advance(1);
  assert.equal(await worker.tick(), 1);
  const seekerView = (await w.svc.getCard({ userId: w.seeker, cardId: card.id })).card;
  assert.equal(seekerView.label, LABEL.WAITING_FOR_SEEKER_DECISION);
  assert.deepEqual(names(seekerView), ["extend_24h", "make_unlimited", "remove", "find_more_donors"]);
  assert.equal(seekerView.deadline.kind, "pending_decision");
  const donorView = (await w.svc.getCard({ userId: w.donorUser, cardId: card.id })).card;
  assert.deepEqual(donorView.allowedActions[0], { action: "accept", enabled: false, reason: "DECISION_WINDOW" });
  assert.ok(w.db.notes.some((n) => n.userId === w.seeker && n.eventKey.includes(":pending_decision:")));

  w.advance(2);
  const r = await must(act(w, w.seeker, card.id, "extend_24h"));
  assert.equal(r.card.label, null);
  assert.equal(new Date(r.card.deadline.at).getTime(), w.clock.now + 24 * H);
  assert.ok(w.db.notes.some((n) => n.userId === w.donorUser && n.eventKey.includes(":back_to_pending:")));
  // the donor can accept again
  await must(act(w, w.donorUser, card.id, "accept"));
});

test("Pending decision lapse: Expired after 12h with no choice (T-08)", async () => {
  const w = makeWorld();
  const { card } = await send(w);
  const worker = workerFor(w);
  w.advance(24);
  await worker.tick();
  w.advance(12);
  assert.equal(await worker.tick(), 1);
  assert.equal(stored(w, card.id).lc.final.status, FINAL.EXPIRED);
  assert.equal(await worker.tick(), 0); // nothing left due
});

test("Make Unlimited, check-ins every 72h, Still Needed, and the end after a second unanswered prompt (T-42)", async () => {
  const w = makeWorld();
  const { card } = await send(w);
  const worker = workerFor(w);
  w.advance(24);
  await worker.tick();
  const u = await must(act(w, w.seeker, card.id, "make_unlimited"));
  assert.equal(u.card.validity.unlimited, true);
  assert.equal(u.card.deadline, null);
  w.advance(72);
  assert.equal(await worker.tick(), 1);
  let v = (await w.svc.getCard({ userId: w.seeker, cardId: card.id })).card;
  assert.equal(v.checkIn.prompts, 1);
  assert.deepEqual(names(v), ["cancel_request", "checkin_still_needed", "checkin_no_longer_needed"]);
  await must(act(w, w.seeker, card.id, "checkin_still_needed"));
  assert.equal((await w.svc.getCard({ userId: w.seeker, cardId: card.id })).card.checkIn, null);
  // next prompt 72h after the answer; then a second prompt after 24h; Expired 24h later
  w.advance(72);
  await worker.tick();
  w.advance(24);
  await worker.tick();
  assert.equal(stored(w, card.id).lc.checkIn.prompts, 2);
  w.advance(24);
  await worker.tick();
  assert.equal(stored(w, card.id).lc.final.status, FINAL.EXPIRED);
});

test("Check-in: No Longer Needed cancels the request", async () => {
  const w = makeWorld();
  const { card } = await send(w, { unlimited: true });
  w.advance(72);
  await workerFor(w).tick();
  const r = await must(act(w, w.seeker, card.id, "checkin_no_longer_needed"));
  assert.equal(r.card.final.status, FINAL.CANCELLED_BY_SEEKER);
});

test("Remove and Find More Donors in the decision window", async () => {
  const w = makeWorld();
  const { card } = await send(w);
  w.advance(24);
  await workerFor(w).tick();
  const more = await must(act(w, w.seeker, card.id, "find_more_donors"));
  assert.deepEqual(more.next, ["add_another_donor"]);
  assert.equal(more.card.version, stored(w, card.id).lc.version); // the card did not change
  const r = await must(act(w, w.seeker, card.id, "remove"));
  assert.equal(r.card.final.status, FINAL.CANCELLED_BY_SEEKER);
});

test("Accepted: post-Accept window, A2, Keep This Donor, and A2 expiry (T-17, T-18, T-19)", async () => {
  const w = makeWorld();
  const { card } = await send(w, { hours: 72 });
  const worker = workerFor(w);
  w.advance(1);
  await must(act(w, w.donorUser, card.id, "accept")); // window to 25h
  w.advance(24);
  assert.equal(await worker.tick(), 1);
  let v = (await w.svc.getCard({ userId: w.seeker, cardId: card.id })).card;
  assert.equal(v.stage, STAGE.ACCEPTED);
  assert.equal(v.label, LABEL.WAITING_FOR_SEEKER_DECISION);
  assert.deepEqual(names(v), ["keep", "no_longer_need"]);
  const donorV = (await w.svc.getCard({ userId: w.donorUser, cardId: card.id })).card;
  assert.deepEqual(donorV.allowedActions[0], { action: "choose", enabled: false, reason: "DECISION_WINDOW" });
  w.advance(2);
  const kept = await must(act(w, w.seeker, card.id, "keep"));
  // K = 27h, T1 = 72h: min(K+24h, max(T1, K+12h)) = 51h
  assert.equal(new Date(kept.card.deadline.at).getTime(), T0 + 51 * H);
  assert.ok(w.db.notes.some((n) => n.userId === w.donorUser && n.eventKey.includes(":kept:")));
  w.advance(24);
  await worker.tick(); // A2 again at 51h
  w.advance(12);
  await worker.tick();
  assert.equal(stored(w, card.id).lc.final.status, FINAL.EXPIRED);
});

test("Keep vs A2 expiry race: whichever is recorded first wins; the other is refused", async () => {
  const w = makeWorld();
  const { card } = await send(w, { hours: 72 });
  await must(act(w, w.donorUser, card.id, "accept"));
  w.advance(24);
  await workerFor(w).tick();
  const version = stored(w, card.id).lc.version;
  w.advance(12);
  // the worker expires the card first; the seeker's Keep from a stale screen loses
  await workerFor(w).tick();
  const late = await act(w, w.seeker, card.id, "keep", { version });
  assert.equal(late.code, "REQUEST_CHANGED");
  assert.equal(late.card.final.status, FINAL.EXPIRED);
});

test("7-day lifetime: +24 hours and Keep are disabled with a reason; held time does not count", async () => {
  const w = makeWorld();
  const { card } = await send(w, { hours: 168 });
  const worker = workerFor(w);
  w.advance(168);
  await worker.tick();
  const r = await act(w, w.seeker, card.id, "extend_24h");
  assert.equal(r.code, "ACTION_DISABLED");
  assert.equal(r.reason, "LIFETIME_7_DAYS");
  await must(act(w, w.seeker, card.id, "make_unlimited")); // still allowed

  // A card held for 3 days of its 7 still has lifetime left
  const w2 = makeWorld();
  const seekerB = w2.addSeeker("user-seekerB");
  const main = await send(w2, { hours: 168 }, seekerB);
  const held = await send(w2, { hours: 168 });
  await must(act(w2, w2.donorUser, main.card.id, "accept"));
  for (let i = 0; i < 7; i += 1) {
    await must(act(w2, w2.donorUser, main.card.id, "choose"));
    assert.deepEqual(stored(w2, held.card.id).lc.holdReasons, [HOLD.DONOR_BUSY]);
    w2.advance(11); // inside the 12h of T2 each time, 77h in all
    await must(act(w2, w2.donorUser, main.card.id, "cancel_selection"));
  }
  const live = stored(w2, held.card.id).lc;
  assert.equal(live.lifetimeMs, 0); // the 77h on hold were not counted
});

test("worker on several instances: a card is moved once", async () => {
  const w = makeWorld();
  const { card } = await send(w);
  w.advance(24);
  const [a, b] = await Promise.all([workerFor(w).tick(), workerFor(w).tick()]);
  assert.equal(a + b, 1);
  assert.equal(w.db.events.filter((e) => e.requestId === card.id && e.type === "v2_t1_lapse").length, 1);
});

test("worker is wired in server.js and only scans due new-engine cards", () => {
  const server = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.match(server, /requestLifecycle\/worker"\)\.initLifecycleV2Worker\(\)/);
  const repo = fs.readFileSync(path.join(__dirname, "../services/requestLifecycle/repo.js"), "utf8");
  assert.match(repo, /listDueCards: \(now, limit\) =>\s+DonationRequest\.find\(\{ \.\.\.V2, "lc\.nextDeadlineAt": \{ \$lte: now \} \}\)/);
  const { DonationRequest } = require("../models/formModel");
  const idx = DonationRequest.schema.indexes().find(([f]) => f["lc.nextDeadlineAt"] === 1);
  assert.deepEqual(idx[1].partialFilterExpression, { engine: "v2", "lc.nextDeadlineAt": { $type: "date" } });
});
