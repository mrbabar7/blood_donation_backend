// Phase 1, Step 8: Requests Active / History (chips, N-3 groups, N-4 default, sort,
// filters, paging), the Home dock summary, account deletion while committed
// (RL-51) and the Availability switch lock (RL-52, RL-78). In-memory repository.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const lists = require("../services/requestLifecycle/lists");
const { makeWorld, H } = require("./helpers/lifecycleWorld");

const act = (w, userId, cardId, action, body) => w.svc.act({ userId, cardId, action, body });
const stored = (w, id) => w.db.cards.find((c) => c._id === id);
async function must(p) {
  const r = await p;
  assert.equal(r.ok, true, `${r.code} ${r.reason || ""}`);
  return r;
}
const send = (w, seeker, donorId, validity = { hours: 72 }) =>
  must(w.svc.createSimpleRequest({ seekerUserId: seeker, body: { donorId, bloodGroup: "O+", validity } }));
const ids = (page) => page.items.map((v) => v.id);
const chipMap = (page) => Object.fromEntries(page.chips.map((c) => [c.chip, c.count]));

// The main seeker with four cards in different stages:
//  a: Pending (donor1)            b: Accepted (donor2, the seeker waits)
//  c: Seeker Selected (donor3)    d: Cancelled by Seeker (donor4) -> History
async function seekerWorld() {
  const w = makeWorld();
  const d2 = w.addDonor(2);
  const d3 = w.addDonor(3);
  const d4 = w.addDonor(4);
  const a = await send(w, w.seeker, "donor1");
  w.advance(1);
  const b = await send(w, w.seeker, d2._id);
  await must(act(w, d2.userId, b.card.id, "accept"));
  w.advance(1);
  const c = await send(w, w.seeker, d3._id);
  await must(act(w, d3.userId, c.card.id, "accept"));
  await must(act(w, d3.userId, c.card.id, "choose"));
  w.advance(1);
  const d = await send(w, w.seeker, d4._id);
  await must(act(w, w.seeker, d.card.id, "cancel_request"));
  return { w, d2, d3, d4, a: a.card.id, b: b.card.id, c: c.card.id, d: d.card.id };
}

test("Active tab: chips with counts, empty chips hidden, 'Needs you' default when an action waits (N-4)", async () => {
  const { w, a, b, c } = await seekerWorld();
  const page = await must(w.svc.listCards({ userId: w.seeker, query: { role: "seeker" } }));
  assert.deepEqual(page.tabs, { active: 3, history: 1 });
  assert.equal(page.chip, "needs_you", "Confirm Arrangement waits on the seeker");
  assert.deepEqual(ids(page), [c]);
  assert.deepEqual(chipMap(page), { all: 3, needs_you: 1, pending: 1, accepted: 1, seeker_selected: 1 });
  const all = await must(w.svc.listCards({ userId: w.seeker, query: { role: "seeker", chip: "all" } }));
  // needs action first, then the others by nearest deadline
  assert.equal(ids(all)[0], c);
  assert.deepEqual(new Set(ids(all)), new Set([a, b, c]));
  assert.equal(all.items[0].needsYou, true);
});

test("'All' is the default when nothing waits on the user", async () => {
  const w = makeWorld();
  await send(w, w.seeker, "donor1");
  const page = await must(w.svc.listCards({ userId: w.seeker, query: {} }));
  assert.equal(page.chip, "all");
  assert.equal(page.total, 1);
  // the donor has Accept waiting
  const donorPage = await must(w.svc.listCards({ userId: w.donorUser, query: { role: "donor" } }));
  assert.equal(donorPage.chip, "needs_you");
  assert.equal(donorPage.items[0].role, "donor");
});

test("History tab: N-3 groups, exact status kept, ended newest first", async () => {
  const { w, d, b, d2 } = await seekerWorld();
  w.advance(1);
  await must(act(w, d2.userId, b, "cant_help_now"));
  const page = await must(w.svc.listCards({ userId: w.seeker, query: { role: "seeker", tab: "history" } }));
  assert.equal(page.chip, "all");
  assert.deepEqual(ids(page), [b, d]);
  assert.deepEqual(chipMap(page), { all: 2, cancelled_ended: 1, declined_released: 1 });
  assert.equal(page.items[0].final.status, "withdrawn");
  assert.equal(page.items[0].historyGroup, "declined_released");
  const only = await must(w.svc.listCards({ userId: w.seeker, query: { role: "seeker", tab: "history", chip: "cancelled_ended" } }));
  assert.deepEqual(ids(only), [d]);
  assert.equal(only.items[0].final.status, "cancelled_by_seeker");
});

test("every final status belongs to exactly one History group (N-3)", () => {
  const { FINALS } = require("../services/requestLifecycle/statuses");
  for (const f of FINALS) {
    const groups = Object.entries(lists.HISTORY_GROUPS).filter(([, s]) => s.includes(f));
    assert.equal(groups.length, 1, f);
  }
});

test("sort, method, date and search filters; paging with a cursor", async () => {
  const { w, a, b, c } = await seekerWorld();
  const newest = await must(w.svc.listCards({ userId: w.seeker, query: { chip: "all", sort: "newest" } }));
  assert.deepEqual(ids(newest), [c, b, a]);
  const oldest = await must(w.svc.listCards({ userId: w.seeker, query: { chip: "all", sort: "oldest" } }));
  assert.deepEqual(ids(oldest), [a, b, c]);
  const none = await must(w.svc.listCards({ userId: w.seeker, query: { chip: "all", method: "streak" } }));
  assert.equal(none.total, 0);
  const simple = await must(w.svc.listCards({ userId: w.seeker, query: { chip: "all", method: "simple,bogus" } }));
  assert.equal(simple.total, 3);
  const recent = await must(w.svc.listCards({ userId: w.seeker, query: { chip: "all", from: new Date(w.clock.now - 2.5 * H).toISOString() } }));
  assert.deepEqual(new Set(ids(recent)), new Set([b, c]));
  const p1 = await must(w.svc.listCards({ userId: w.seeker, query: { chip: "all", sort: "oldest", limit: "2" } }));
  assert.deepEqual(ids(p1), [a, b]);
  assert.equal(p1.nextCursor, "2");
  const p2 = await must(w.svc.listCards({ userId: w.seeker, query: { chip: "all", sort: "oldest", limit: "2", cursor: p1.nextCursor } }));
  assert.deepEqual(ids(p2), [c]);
  assert.equal(p2.nextCursor, null);
  const byName = await must(w.svc.listCards({ userId: w.seeker, query: { role: "donor" } }));
  assert.equal(byName.total, 0, "a seeker with no donor profile has no donor cards");
});

test("lists never leak contact details before Arrangement Confirmed", async () => {
  const { w } = await seekerWorld();
  const page = await must(w.svc.listCards({ userId: w.seeker, query: { chip: "all" } }));
  for (const v of page.items) assert.equal(v.donor.phone, "");
});

test("Home summary (seeker): counts, top item by priority, groups", async () => {
  const { w, c } = await seekerWorld();
  const h = await must(w.svc.home({ userId: w.seeker, role: "seeker" }));
  assert.equal(h.activeCount, 3);
  assert.equal(h.needsYouCount, 1);
  assert.equal(h.top.id, c);
  assert.deepEqual(h.needsYou, [c]);
  assert.equal(h.groups.needs_you.length, 1);
  assert.equal(h.groups.in_progress.length, 2);
  assert.equal(h.commitment, null);
  assert.equal(h.tiles, null);
});

test("Home summary (donor): the commitment is pinned and held cards are grouped under it (E, 11)", async () => {
  const w = makeWorld();
  const seekerB = w.addSeeker("user-seekerB");
  const a = await send(w, w.seeker, "donor1");
  const b = await send(w, seekerB, "donor1");
  await must(act(w, w.donorUser, a.card.id, "accept"));
  await must(act(w, w.donorUser, b.card.id, "accept"));
  await must(act(w, w.donorUser, a.card.id, "choose"));
  const h = await must(w.svc.home({ userId: w.donorUser, role: "donor" }));
  assert.equal(h.commitment.id, a.card.id);
  assert.deepEqual(h.groups.on_hold.map((v) => v.id), [b.card.id]);
  assert.equal(h.groups.needs_you.length + h.groups.in_progress.length, 0);
  assert.deepEqual(h.tiles, { needs_reply: 0, waiting_on_seeker: 1, on_hold: 1, completed: 0 });
});

test("account deletion: refused while committed, as donor or as seeker (RL-51)", async () => {
  const w = makeWorld();
  const a = await send(w, w.seeker, "donor1");
  await must(act(w, w.donorUser, a.card.id, "accept"));
  await must(act(w, w.donorUser, a.card.id, "choose"));
  const asDonor = await w.svc.closeAccount({ userId: w.donorUser });
  assert.equal(asDonor.ok, false);
  assert.equal(asDonor.code, "ACCOUNT_COMMITTED");
  assert.equal(asDonor.cardId, a.card.id);
  const asSeeker = await w.svc.closeAccount({ userId: w.seeker });
  assert.equal(asSeeker.code, "ACCOUNT_COMMITTED");
  assert.equal(stored(w, a.card.id).lc.final.status, null, "nothing ended");
});

test("account deletion otherwise ends the user's open cards as Account Closed and tells the other party (T-41)", async () => {
  const w = makeWorld();
  const d2 = w.addDonor(2);
  const a = await send(w, w.seeker, "donor1");
  const b = await send(w, w.seeker, d2._id);
  await must(act(w, d2.userId, b.card.id, "accept"));
  const r = await must(w.svc.closeAccount({ userId: w.seeker }));
  assert.deepEqual(new Set(r.ended), new Set([a.card.id, b.card.id]));
  for (const id of [a.card.id, b.card.id]) assert.equal(stored(w, id).lc.final.status, "account_closed");
  assert.ok(w.db.notes.some((n) => n.userId === w.donorUser && n.eventKey.includes(":account_closed:")));
  assert.ok(w.db.notes.some((n) => n.userId === d2.userId && n.eventKey.includes(":account_closed:")));
  // a user with no cards: nothing to do
  assert.deepEqual((await must(w.svc.closeAccount({ userId: "user-nobody" }))).ended, []);
});

test("Availability switch: cannot be turned off while committed; switching off reports open cards (RL-52, RL-78)", async () => {
  const { Donor, DonationRequest } = require("../models/formModel");
  const { updateDonorProfile } = require("../controllers/donorController/updateDonorProfile");
  const orig = { findOne: Donor.findOne, count: DonationRequest.countDocuments };
  let doc;
  Donor.findOne = async () => doc;
  DonationRequest.countDocuments = async (f) => (f.engine === "v2" && f["lc.final.status"] === null ? 2 : -1);
  const call = async (body) => {
    const out = {};
    const res = { status: (s) => ((out.status = s), res), json: (b) => ((out.body = b), res) };
    await updateDonorProfile({ user: { id: "u1" }, body, headers: {} }, res);
    return out;
  };
  try {
    doc = { _id: "d1", commitmentCardId: "c1", isAvailable: true, nextAvailableDate: null, save: async () => {} };
    let r = await call({ isAvailable: false });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "SWITCH_LOCKED_COMMITTED");
    assert.equal(doc.isAvailable, true);

    doc = { _id: "d1", commitmentCardId: null, isAvailable: true, nextAvailableDate: null, save: async () => {} };
    r = await call({ isAvailable: "false", availabilitySwitch: true });
    assert.equal(r.status, 200);
    assert.equal(doc.availabilitySwitch, false, "the donor's own choice is kept apart from resting (TB-4)");
    assert.equal(r.body.openCards, 2);

    r = await call({ fullName: "X" });
    assert.equal(r.status, 200);
    assert.equal(r.body.openCards, undefined);
  } finally {
    Donor.findOne = orig.findOne;
    DonationRequest.countDocuments = orig.count;
  }
});

// ------------------------------------------------------------------ discovery card states (D)
test("discovery: open card, 24h rejection block and pending/accepted counts per donor; nothing while the switch is off", async () => {
  const { lifecycleFor, attachLifecycleState } = require("../services/requestLifecycle/discovery");
  const at = new Date("2026-01-05T04:00:00Z");
  const map = lifecycleFor(["d1", "d2", "d3"], {
    open: [{ _id: "card9", donorId: "d1" }],
    rejected: [{ donorId: "d2", lc: { final: { at } } }],
    counts: [
      { _id: { donorId: "d3", stage: "pending" }, n: 2 },
      { _id: { donorId: "d3", stage: "accepted" }, n: 1 },
    ],
  });
  assert.equal(map.get("d1").openCardId, "card9");
  assert.equal(map.get("d2").rejectionBlockUntil, "2026-01-06T04:00:00.000Z");
  assert.deepEqual([map.get("d3").pending, map.get("d3").accepted], [2, 1]);
  const donors = [{ _id: "507f1f77bcf86cd799439011" }];
  await attachLifecycleState("507f1f77bcf86cd799439012", donors, { enabled: async () => false });
  assert.equal("lifecycle" in donors[0], false);
});
