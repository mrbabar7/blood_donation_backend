// A Streak campaign is one item for its seeker on every surface (UI/UX F, N-6): the
// dock, the sheet, Requests Active and History, with one count everywhere. "Needs
// you" covers every action of UI/UX F for both roles.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { makeWorld, T0, H } = require("./helpers/lifecycleWorld");

const act = (w, userId, cardId, action, body = {}) => w.svc.act({ userId, cardId, action, body });
const iso = (ms) => new Date(ms).toISOString();
async function must(p) {
  const r = await p;
  assert.equal(r.ok, true, `${r.code} ${JSON.stringify(r.skipped || r.reason || "")}`);
  return r;
}
async function streak({ units = 3, donors = units, date = null, unlimited = false } = {}) {
  const w = makeWorld();
  const ds = [w.db.donors[0]];
  for (let i = 2; i <= donors; i += 1) ds.push(w.addDonor(i));
  const r = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "streak", bloodGroup: "O+", units, date, donorIds: ds.map((d) => d._id) } }));
  if (unlimited) await must(w.svc.campaignAction({ userId: w.seeker, requestId: r.request.id, action: "make_unlimited" }));
  return { w, id: r.request.id, ds, cards: ds.map((d) => w.db.cards.find((c) => c.donorId === d._id)._id) };
}
const run = async (w, user, id, ...actions) => {
  for (const [u, a] of actions) await must(act(w, u === "d" ? user : w.seeker, id, a));
};
const home = (w, userId = w.seeker, role = "seeker") => must(w.svc.home({ userId, role }));
const list = (w, query = {}, userId = w.seeker) => must(w.svc.listCards({ userId, query: { role: userId === w.seeker ? "seeker" : "donor", chip: "all", ...query } }));

/** Home, the dock and Requests must always show the same numbers. */
async function sameNumbers(w, { active, needsYou }) {
  const h = await home(w);
  const l = await list(w);
  assert.equal(h.activeCount, active, "Home active");
  assert.equal(l.tabs.active, active, "Requests Active tab");
  assert.equal(l.total, active, "Requests Active list");
  assert.equal(h.groups.needs_you.length + h.groups.in_progress.length + h.groups.on_hold.length, active, "sheet rows");
  assert.equal(h.needsYouCount, needsYou, "Home needs you");
  assert.equal((l.chips.find((c) => c.chip === "needs_you") || { count: 0 }).count, needsYou, "Needs you chip");
  assert.equal(h.needsYou.length, needsYou);
  return { h, l };
}

test("a running campaign is one row with its unit progress, beside the seeker's other requests", async () => {
  const { w, id, cards } = await streak({ units: 3 });
  const other = w.addDonor(9);
  await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: other._id, bloodGroup: "O+" } }));
  await run(w, w.donorUser, cards[0], ["d", "accept"]);
  const { h, l } = await sameNumbers(w, { active: 2, needsYou: 0 });
  const row = l.items.find((v) => v.kind === "campaign");
  assert.equal(row.id, id);
  assert.equal(row.campaign.unitsTotal, 3);
  assert.deepEqual(row.campaign.counts, { completed: 0, in_progress: 3, open: 0 });
  assert.deepEqual(row.campaign.units.map((u) => u.stage), ["accepted", "pending", "pending"]);
  assert.equal(row.deadline.kind, "cd");
  assert.equal(row.deadline.at, iso(T0 + 24 * H));
  assert.equal(row.attention, null);
  assert.ok(!l.items.some((v) => v.kind === "card" && v.method === "streak"), "its cards are inside it");
  assert.ok(h.groups.in_progress.some((v) => v.id === id));
  // Chips and filters see the stages inside the campaign
  assert.deepEqual((await list(w, { chip: "accepted" })).items.map((v) => v.id), [id]);
  assert.deepEqual((await list(w, { chip: "all", method: "streak" })).items.map((v) => v.id), [id]);
  assert.deepEqual((await list(w, { chip: "all", q: "donor 2" })).items.map((v) => v.id), [id]);
});

test("a campaign whose Units are all open stays visible and asks for donors", async () => {
  const { w, id, ds, cards } = await streak({ units: 2 });
  for (const [i, d] of ds.entries()) await run(w, d.userId, cards[i], ["d", "cant_help_now"]);
  const { h } = await sameNumbers(w, { active: 1, needsYou: 1 });
  assert.equal(h.top.id, id);
  assert.equal(h.top.attention.kind, "open_unit");
  assert.equal(h.top.attention.count, 2);
  assert.equal(h.top.attention.at, iso(T0 + 12 * H), "the 12h guided offer");
  assert.deepEqual(h.top.campaign.counts, { completed: 0, in_progress: 0, open: 2 });
  // After the offer the Unit stays open and still needs the seeker
  w.advance(13);
  const later = (await home(w)).top;
  assert.equal(later.attention.kind, "open_unit");
  assert.equal(later.attention.at, null);
  assert.equal(later.deadline.kind, "cd");
});

test("the campaign decision is urgent: needs you, on top, with its 12h deadline", async () => {
  const { w, id } = await streak({ units: 2 });
  const other = w.addDonor(9);
  const s = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: other._id, bloodGroup: "O+", validity: { hours: 168 } } }));
  w.advance(24);
  const { h } = await sameNumbers(w, { active: 2, needsYou: 1 });
  assert.equal(h.top.id, id);
  assert.deepEqual(h.needsYou, [id]);
  assert.equal(h.top.attention.kind, "campaign_decision");
  assert.equal(h.top.deadline.at, iso(T0 + 36 * H));
  assert.ok(h.groups.in_progress.some((v) => v.id === s.card.id));
});

test("the Unlimited check-in of a campaign needs you, with its 24h answer time", async () => {
  const { w } = await streak({ units: 2, unlimited: true });
  w.advance(72);
  const { h } = await sameNumbers(w, { active: 1, needsYou: 1 });
  assert.equal(h.top.attention.kind, "campaign_checkin");
  assert.equal(h.top.attention.at, iso(T0 + 96 * H));
});

test("a donor's choice inside a campaign needs you and names the card and the unit", async () => {
  const { w, cards, ds } = await streak({ units: 2 });
  await run(w, ds[1].userId, cards[1], ["d", "accept"], ["d", "choose"]);
  const { h } = await sameNumbers(w, { active: 1, needsYou: 1 });
  assert.equal(h.top.attention.kind, "confirm_arrangement");
  assert.equal(h.top.attention.cardId, cards[1]);
  assert.equal(h.top.attention.unitNumber, 2);
  assert.equal(h.top.attention.donorName, "Donor 2");
  assert.equal(h.top.deadline.at, iso(T0 + 12 * H));
});

test("a closing campaign stays until its committed card ends; then it is one History row under the right group", async () => {
  const { w, id, cards, ds } = await streak({ units: 2 });
  await run(w, w.donorUser, cards[0], ["d", "accept"], ["d", "choose"], ["s", "confirm_arrangement"], ["d", "donation_started"]);
  await must(w.svc.campaignAction({ userId: w.seeker, requestId: id, action: "end_campaign" }));
  const { h } = await sameNumbers(w, { active: 1, needsYou: 1 });
  assert.equal(h.top.campaign.status, "closing");
  assert.equal(h.top.attention.kind, "mark_complete");
  await run(w, w.donorUser, cards[0], ["s", "mark_complete"]);
  await sameNumbers(w, { active: 0, needsYou: 0 });
  const history = await list(w, { tab: "history" });
  assert.deepEqual(history.items.map((v) => [v.id, v.final.status, v.historyGroup]), [[id, "partially_fulfilled", "not_completed"]]);
  assert.deepEqual(history.items[0].campaign.counts, { completed: 1, in_progress: 0, open: 1 });
  // The donors still see their own cards
  assert.equal((await list(w, { tab: "history" }, ds[1].userId)).items[0].final.status, "campaign_ended");
  assert.equal((await home(w, w.donorUser, "donor")).completedCount, 1);
});

test("a Fulfilled campaign counts once in Fulfilled, like History Completed", async () => {
  const { w, cards, ds } = await streak({ units: 2 });
  for (const [i, d] of ds.entries()) await run(w, d.userId, cards[i], ["d", "accept"], ["d", "choose"], ["s", "confirm_arrangement"], ["d", "donation_started"], ["s", "mark_complete"]);
  const h = await home(w);
  const l = await list(w, { tab: "history" });
  assert.equal(h.completedCount, 1);
  assert.equal(l.tabs.history, 1);
  assert.equal(l.chips.find((c) => c.chip === "completed").count, 1);
});

test("a donor counts their own cards, never the whole campaign", async () => {
  const { w } = await streak({ units: 3 });
  const h = await home(w, w.donorUser, "donor");
  assert.equal(h.activeCount, 1);
  assert.equal(h.top.kind, "card");
  assert.equal(h.top.campaign.unitsTotal, 3);
});

// ------------------------------------------------------------------ Needs you
async function started() {
  const w = makeWorld();
  const r = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+" } }));
  await run(w, w.donorUser, r.card.id, ["d", "accept"], ["d", "choose"], ["s", "confirm_arrangement"], ["d", "donation_started"]);
  return { w, id: r.card.id };
}

test("the answer to a failure report needs you, on the side that did not report", async () => {
  const a = await started();
  await run(a.w, a.w.donorUser, a.id, ["s", "donation_didnt_happen"]);
  assert.equal((await home(a.w, a.w.donorUser, "donor")).needsYouCount, 1, "donor answers");
  assert.equal((await home(a.w)).needsYouCount, 0, "the seeker reported");

  const b = await started();
  await run(b.w, b.w.donorUser, b.id, ["d", "cant_proceed"]);
  assert.equal((await home(b.w)).needsYouCount, 1, "seeker answers");
  assert.equal((await home(b.w, b.w.donorUser, "donor")).needsYouCount, 0, "the donor reported");
});

test("Needs Attention: a statement not given yet and held cards to release need the donor", async () => {
  const { w, id } = await started();
  const other = w.addSeeker("user-other");
  // A second seeker's request reaches the donor while the commitment runs: it is held
  const o = await w.svc.createSimpleRequest({ seekerUserId: other, body: { donorId: "donor1", bloodGroup: "O+" } });
  assert.equal(o.ok, false, "a committed donor gets no new request");
  w.advance(72);
  await must(w.svc.getCard({ userId: w.seeker, cardId: id }));
  let h = await home(w, w.donorUser, "donor");
  assert.equal(h.commitment.stage, "needs_attention");
  assert.equal(h.needsYouCount, 1);
  await run(w, w.donorUser, id, ["d", "i_have_donated"]);
  h = await home(w, w.donorUser, "donor");
  assert.equal(h.needsYouCount, 0);
});

test("held cards ask to be released only while the commitment is in Needs Attention", async () => {
  const w = makeWorld();
  const other = w.addSeeker("user-other");
  const a = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+" } }));
  const b = await must(w.svc.createSimpleRequest({ seekerUserId: other, body: { donorId: "donor1", bloodGroup: "O+" } }));
  await run(w, w.donorUser, a.card.id, ["d", "accept"], ["d", "choose"], ["s", "confirm_arrangement"], ["d", "donation_started"]);
  let h = await home(w, w.donorUser, "donor");
  assert.deepEqual(h.groups.on_hold.map((v) => v.id), [b.card.id]);
  assert.equal(h.needsYouCount, 0);
  w.advance(72);
  h = await home(w, w.donorUser, "donor");
  assert.deepEqual(h.groups.needs_you.map((v) => v.id), [b.card.id]);
  assert.equal(h.needsYouCount, 2);
});

test("a decision window without +24 hours still needs the seeker", async () => {
  const w = makeWorld();
  await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+", validity: { hours: 168 } } }));
  w.advance(168);
  const h = await home(w);
  assert.equal(h.top.allowedActions.find((x) => x.action === "extend_24h").enabled, false);
  assert.equal(h.needsYouCount, 1);
});
