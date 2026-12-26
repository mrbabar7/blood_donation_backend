// Deadlines and cutoffs decide at their exact time (FD 4.3, FD 6), not at the
// worker's next pass. No worker runs in this file: every outcome below is written by
// the tap, or by the read, that comes after the deadline.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { FINAL, STAGE } = require("../services/requestLifecycle/statuses");
const { makeWorld, T0, H } = require("./helpers/lifecycleWorld");
const sm = require("../services/requestLifecycle/stateMachine");

const act = (w, userId, cardId, action, body = {}) => w.svc.act({ userId, cardId, action, body });
const stored = (w, id) => w.db.cards.find((c) => c._id === String(id));
const find = (card, a) => card.allowedActions.find((x) => x.action === a);
const SECOND = 1 / 3600; // in hours
async function must(p) {
  const r = await p;
  assert.equal(r.ok, true, `${r.code} ${JSON.stringify(r.skipped || r.reason || "")}`);
  return r;
}
async function simple(w = makeWorld()) {
  const r = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+" } }));
  return { w, id: r.card.id };
}
async function appointment({ units = 1, donors = 1 } = {}) {
  const w = makeWorld();
  const ds = [w.db.donors[0]];
  for (let i = 2; i <= donors; i += 1) ds.push(w.addDonor(i));
  const r = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "appointment", bloodGroup: "O+", date: "2026-01-09", units, donorIds: ds.map((d) => d._id) } }));
  return { w, requestId: r.request.id, id: r.card.id };
}
async function streak({ units = 2 } = {}) {
  const w = makeWorld();
  const ds = [w.db.donors[0]];
  for (let i = 2; i <= units; i += 1) ds.push(w.addDonor(i));
  const r = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "streak", bloodGroup: "O+", units, donorIds: ds.map((d) => d._id) } }));
  return { w, requestId: r.request.id, id: w.db.cards[0]._id, ds };
}
const CUTOFF_H = 87; // 9 Jan 00:00 PKT = T0 + 87h

/** One tap one second before the deadline works; at it and after it, it is refused. */
async function boundary(prepare, { user, action, outcome }) {
  for (const [offset, allowed] of [[-SECOND, true], [0, false], [SECOND, false]]) {
    const { w, id, hours } = await prepare();
    w.advance(hours + offset);
    const r = await act(w, user(w), id, action);
    if (allowed) {
      assert.equal(r.ok, true, `${action} before the deadline: ${r.code}`);
    } else {
      assert.equal(r.status, 409, `${action} at ${offset}`);
      assert.equal(r.code, "REQUEST_CHANGED");
      outcome(stored(w, id).lc, r.card);
    }
  }
}

test("T1: Accept is refused from the exact expiry; the card waits for the seeker's decision", () =>
  boundary(async () => ({ ...(await simple()), hours: 24 }), {
    user: (w) => w.donorUser,
    action: "accept",
    outcome: (lc, card) => {
      assert.equal(lc.stage, STAGE.PENDING);
      assert.equal(lc.deadline.kind, "pending_decision");
      assert.equal(find(card, "accept").enabled, false);
    },
  }));

test("the 12h decision window: +24 hours is refused from its end; the card is Expired", () =>
  boundary(
    async () => {
      const { w, id } = await simple();
      w.advance(24);
      await w.svc.runDueTrigger(id);
      return { w, id, hours: 12 };
    },
    { user: (w) => w.seeker, action: "extend_24h", outcome: (lc) => assert.equal(lc.final.status, FINAL.EXPIRED) },
  ));

test("post-Accept window: Choose is refused from its end; A2 opens for the seeker", () =>
  boundary(
    async () => {
      const { w, id } = await simple();
      await must(act(w, w.donorUser, id, "accept"));
      return { w, id, hours: (new Date(stored(w, id).lc.deadline.at) - T0) / H };
    },
    { user: (w) => w.donorUser, action: "choose", outcome: (lc) => assert.equal(lc.deadline.kind, "a2") },
  ));

test("T2: Confirm Arrangement is refused from its end; Confirmation Time Ended, Lock and Unit released, the address never shared", () =>
  boundary(
    async () => {
      const { w, id } = await simple();
      await must(act(w, w.donorUser, id, "accept"));
      await must(act(w, w.donorUser, id, "choose"));
      prepared = w;
      return { w, id, hours: 12 };
    },
    {
      user: (w) => w.seeker,
      action: "confirm_arrangement",
      outcome: (lc) => {
        assert.equal(lc.final.status, FINAL.CONFIRMATION_TIME_ENDED);
        assert.equal(prepared.db.cards[0].contactRevealedAt, null);
        assert.equal(prepared.db.donors[0].commitmentCardId, null);
        assert.equal(prepared.db.units[0].state, "open");
      },
    },
  ));
let prepared = null;

test("T3: Donation Started is refused from its end; Donation Not Started", () =>
  boundary(
    async () => {
      const { w, id } = await simple();
      for (const [u, a] of [[w.donorUser, "accept"], [w.donorUser, "choose"], [w.seeker, "confirm_arrangement"]]) await must(act(w, u, id, a));
      return { w, id, hours: (new Date(stored(w, id).lc.deadline.at) - T0) / H };
    },
    { user: (w) => w.donorUser, action: "donation_started", outcome: (lc) => assert.equal(lc.final.status, FINAL.DONATION_NOT_STARTED) },
  ));

test("Appointment cutoff: Confirm Arrangement recorded at or after it is refused (FD 4.3)", () =>
  boundary(
    async () => {
      const { w, id } = await appointment();
      await must(act(w, w.donorUser, id, "accept"));
      w.advance(80);
      await must(act(w, w.donorUser, id, "choose")); // T2 is capped at the cutoff, 7h away
      return { w, id, hours: CUTOFF_H - 80 };
    },
    { user: (w) => w.seeker, action: "confirm_arrangement", outcome: (lc) => assert.equal(lc.final.status, FINAL.CONFIRMATION_TIME_ENDED) },
  ));

test("Appointment cutoff: Choose the Seeker is refused from it; Appointment Window Closed", () =>
  boundary(
    async () => {
      const { w, id } = await appointment();
      await must(act(w, w.donorUser, id, "accept"));
      return { w, id, hours: CUTOFF_H };
    },
    { user: (w) => w.donorUser, action: "choose", outcome: (lc) => assert.equal(lc.final.status, FINAL.APPOINTMENT_WINDOW_CLOSED) },
  ));

test("Choose opens exactly on time: the first tap works although no worker has opened the window", async () => {
  const { w, id } = await appointment();
  const card = (await must(act(w, w.donorUser, id, "accept"))).card;
  w.advance(CUTOFF_H - 48);
  const r = await must(act(w, w.donorUser, id, "choose", { version: card.version }));
  assert.equal(r.card.stage, STAGE.SEEKER_SELECTED);
});

test("an appointment date cannot be moved within 6h of its cutoff, or after it", async () => {
  const near = await appointment();
  near.w.advance(24);
  await near.w.svc.runDueTrigger(near.id);
  await must(act(near.w, near.w.seeker, near.id, "extend_24h"));
  near.w.advance(24);
  await near.w.svc.runDueTrigger(near.id);
  await must(act(near.w, near.w.seeker, near.id, "extend_24h"));
  near.w.advance(24);
  await near.w.svc.runDueTrigger(near.id);
  await must(act(near.w, near.w.seeker, near.id, "extend_24h")); // T0 + 72h, T4 capped at the cutoff
  near.w.advance(CUTOFF_H - 72 - 6);
  const change = () => near.w.svc.changeAppointmentDate({ userId: near.w.seeker, requestId: near.requestId, body: { date: "2026-01-20" } });
  assert.equal((await change()).code, "APPOINTMENT_TOO_SOON");
  near.w.advance(6);
  const late = await change();
  assert.equal(late.code, "REQUEST_CHANGED");
  assert.equal(stored(near.w, near.id).lc.final.status, FINAL.APPOINTMENT_WINDOW_CLOSED);
});

test("Campaign Deadline: Accept is refused from it; the campaign asks for the seeker's decision", async () => {
  const { w, id, requestId } = await streak();
  w.advance(24);
  const r = await act(w, w.donorUser, id, "accept");
  assert.equal(r.code, "REQUEST_CHANGED");
  assert.equal(stored(w, id).lc.stage, STAGE.PENDING);
  assert.equal(w.db.requests.find((x) => x._id === requestId).campaign.status, "awaiting_decision");
  assert.equal(find(r.card, "accept").reason, "CAMPAIGN_FROZEN");
});

test("Campaign Deadline: Extend still works at once; Find Another Donor waits for the decision", async () => {
  const { w, requestId } = await streak();
  w.advance(24);
  const r = await must(w.svc.campaignAction({ userId: w.seeker, requestId, action: "extend", body: { days: 1, version: 0 } }));
  assert.equal(r.campaign.status, "active");
  assert.equal(r.campaign.decisionDueAt, null);

  const b = await streak();
  b.w.addDonor(3);
  await must(act(b.w, b.w.donorUser, b.id, "cant_help_now"));
  b.w.advance(24);
  const f = await b.w.svc.findAnotherDonor({ seekerUserId: b.w.seeker, requestId: b.requestId, unitId: b.w.db.units[0]._id, body: { donorId: "donor3" } });
  assert.equal(f.code, "CAMPAIGN_DECISION_PENDING");
});

test("the campaign decision lapses at 12h: Extend is refused from it and the campaign ends", async () => {
  const { w, requestId } = await streak();
  w.advance(24);
  await w.svc.runCampaignTrigger(requestId);
  w.advance(12);
  const r = await w.svc.campaignAction({ userId: w.seeker, requestId, action: "extend", body: { days: 1 } });
  assert.equal(r.code, "CAMPAIGN_NOT_ACTIVE");
  assert.equal(r.campaign.status, "not_fulfilled");
  assert.ok(w.db.cards.every((c) => c.lc.final.status === FINAL.CAMPAIGN_ENDED));
});

test("reading a card, a list or Home after a deadline shows the outcome, never an action that would be refused", async () => {
  const a = await simple();
  a.w.advance(24);
  assert.equal((await a.w.svc.getCard({ userId: a.w.donorUser, cardId: a.id })).card.deadline.kind, "pending_decision");
  a.w.advance(12);
  const list = await a.w.svc.listCards({ userId: a.w.seeker, query: { role: "seeker", tab: "history" } });
  assert.equal(list.items[0].final.status, FINAL.EXPIRED);
  assert.equal((await a.w.svc.home({ userId: a.w.donorUser, role: "donor" })).activeCount, 0);
});

test("one outcome only: many taps after the deadline and the worker write it once", async () => {
  const { w, id } = await simple();
  w.advance(24);
  await Promise.all([act(w, w.donorUser, id, "accept"), act(w, w.donorUser, id, "accept"), w.svc.runDueTrigger(id)]);
  assert.equal(w.db.events.filter((e) => e.requestId === id && e.type === "v2_t1_lapse").length, 1);
});

test("the state machine itself refuses a card whose deadline has passed", async () => {
  const { w, id } = await simple();
  const lc = stored(w, id).lc;
  const at = new Date(T0 + 24 * H);
  assert.equal(sm.deadlinePassed(lc, new Date(at - 1)), false);
  assert.equal(sm.deadlinePassed(lc, at), true);
  assert.equal(sm.applyAction(lc, "donor", "accept", new Date(at - 1)).ok, true);
  assert.equal(sm.applyAction(lc, "donor", "accept", at).code, "REQUEST_CHANGED");
});
