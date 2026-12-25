// Phase 1, Step 9: Report a Problem (Support Inbox ticket linked to the card, never a
// status change) and Admin monitoring (rows with exact status names and PKT
// deadlines, Needs Attention filter, timeline, counters, permissions).
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { makeWorld } = require("./helpers/lifecycleWorld");
const { createRequestLifecycleService } = require("../services/requestLifecycle/service");
const { createSupportTickets } = require("../services/requestLifecycle/support");
const admin = require("../services/requestLifecycle/adminView");
const { FINALS, STAGES } = require("../services/requestLifecycle/statuses");

const act = (w, userId, cardId, action, body) => w.svc.act({ userId, cardId, action, body });
const stored = (w, id) => w.db.cards.find((c) => c._id === id);
async function must(p) {
  const r = await p;
  assert.equal(r.ok, true, `${r.code} ${r.reason || ""}`);
  return r;
}
const send = (w) => must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+", validity: { hours: 72 } } }));

// A world whose service files tickets into a fake support desk.
function worldWithSupport() {
  const w = makeWorld();
  const tickets = [];
  const support = { fileTicket: async (t) => (tickets.push(t), { ticketId: `t${tickets.length}` }) };
  w.svc = createRequestLifecycleService({ repo: w.repo, inApp: { recordOnce: async () => ({ created: false }) }, support, clock: () => new Date(w.clock.now) });
  return { w, tickets };
}

// ------------------------------------------------------------------ Report a Problem
test("Report a Problem: not before Accept; from Accepted onward it files one ticket and changes nothing", async () => {
  const { w, tickets } = worldWithSupport();
  const { card } = await send(w);
  assert.equal((await w.svc.getCard({ userId: w.seeker, cardId: card.id })).card.canReportProblem, false);
  const early = await w.svc.reportProblem({ userId: w.seeker, cardId: card.id, body: { text: "help" } });
  assert.equal(early.code, "REPORT_NOT_AVAILABLE");

  await must(act(w, w.donorUser, card.id, "accept"));
  assert.equal((await w.svc.getCard({ userId: w.seeker, cardId: card.id })).card.canReportProblem, true);
  const before = JSON.stringify(stored(w, card.id).lc);
  const r = await must(w.svc.reportProblem({ userId: w.donorUser, userName: "Bilal", cardId: card.id, body: { text: "  The seeker is not answering  " } }));
  assert.equal(r.status, 201);
  assert.equal(JSON.stringify(stored(w, card.id).lc), before, "the card never changes");
  assert.equal(tickets.length, 1);
  assert.deepEqual({ role: tickets[0].role, stage: tickets[0].stage, text: tickets[0].text, cardId: String(tickets[0].cardId) }, { role: "donor", stage: "accepted", text: "The seeker is not answering", cardId: card.id });
  assert.ok(w.db.events.some((e) => e.type === "v2_problem_report" && e.requestId === card.id));
});

test("Report a Problem: empty, too long, strangers and ended cards", async () => {
  const { w, tickets } = worldWithSupport();
  const { card } = await send(w);
  await must(act(w, w.donorUser, card.id, "accept"));
  assert.equal((await w.svc.reportProblem({ userId: w.seeker, cardId: card.id, body: { text: "  " } })).code, "TEXT_REQUIRED");
  assert.equal((await w.svc.reportProblem({ userId: w.seeker, cardId: card.id, body: { text: "x".repeat(2001) } })).code, "TEXT_TOO_LONG");
  assert.equal((await w.svc.reportProblem({ userId: "user-stranger", cardId: card.id, body: { text: "hi" } })).code, "NOT_FOUND");
  // still possible after the card ended (it was accepted)
  await must(act(w, w.seeker, card.id, "no_longer_need"));
  await must(w.svc.reportProblem({ userId: w.seeker, cardId: card.id, body: { text: "after end" } }));
  assert.equal(tickets[0].finalStatus, "ended_by_seeker");
});

test("support ticket: reuses the user's conversation, opens it, flags it and links the card", async () => {
  const convs = [];
  const msgs = [];
  const emitted = [];
  const SupportConversation = {
    findOne: () => ({ select: () => ({ lean: async () => convs[0] || null }) }),
    findOneAndUpdate: async (q, u, o) => {
      assert.ok(o.upsert);
      let c = convs[0];
      if (!c) convs.push((c = { ...u.$setOnInsert, tags: [], cardIds: [], unreadByAdmin: 0, priority: "normal" }));
      Object.assign(c, u.$set);
      c.unreadByAdmin += u.$inc.unreadByAdmin;
      for (const [k, v] of Object.entries(u.$addToSet)) if (!c[k].includes(v)) c[k].push(v);
      return c;
    },
  };
  const SupportMessage = { create: async (m) => (msgs.push(m), { _id: `m${msgs.length}`, ...m }) };
  const desk = createSupportTickets({ models: { SupportConversation, SupportMessage }, emitToAdmins: (ev, p) => emitted.push([ev, p]) });
  const r = await desk.fileTicket({ userId: "u1", userName: "Ali", cardId: "c00000000000000000abc123", role: "seeker", stage: "accepted", text: "No reply" });
  assert.equal(r.ticketId, "m1");
  assert.equal(convs[0].status, "open");
  assert.equal(convs[0].priority, "high");
  assert.deepEqual(convs[0].tags, ["request_problem"]);
  assert.deepEqual(convs[0].cardIds, ["c00000000000000000abc123"]);
  assert.equal(msgs[0].kind, "problem_report");
  assert.equal(msgs[0].cardId, "c00000000000000000abc123");
  assert.match(msgs[0].text, /^\[Report a Problem · request ABC123 · seeker · accepted\]\nNo reply$/);
  assert.equal(emitted[0][0], "support:new_message");
  // an urgent conversation stays urgent
  convs[0].priority = "urgent";
  await desk.fileTicket({ userId: "u1", userName: "Ali", cardId: "c2", role: "seeker", stage: "accepted", text: "again" });
  assert.equal(convs[0].priority, "urgent");
  assert.equal(convs[0].unreadByAdmin, 2);
});

test("support models: the new fields are additive with defaults", () => {
  const { SupportMessage, SupportConversation } = require("../models/supportMessageModel");
  const m = new SupportMessage({ userId: "64b000000000000000000001", senderType: "user", senderName: "A", text: "x" });
  assert.equal(m.kind, "message");
  assert.equal(m.cardId, null);
  assert.deepEqual([...new SupportConversation({ userId: "64b000000000000000000001" }).cardIds], []);
});

// ------------------------------------------------------------------ Admin monitoring
test("admin rows: exact status names, stage, PKT deadline, held and Needs Attention; no contact details", async () => {
  const w = makeWorld();
  const { card } = await send(w);
  await must(act(w, w.donorUser, card.id, "accept"));
  const row = admin.adminRow(stored(w, card.id), { fullName: "Bilal" });
  assert.equal(row.statusName, "Accepted");
  assert.equal(row.method, "simple");
  assert.equal(row.donor.name, "Bilal");
  assert.ok(row.deadline.pktTime && row.deadline.pktDate);
  assert.equal(row.needsAttention, false);
  assert.ok(!JSON.stringify(row).includes("0300-1111111"));
  assert.ok(!JSON.stringify(row).includes("Mall Road"));
  for (const k of [...STAGES, ...FINALS]) assert.ok(admin.nameOf(k) && admin.nameOf(k) !== k, k);
});

test("admin filters: Needs Attention, On Hold, open, ended, one stage, one final status", () => {
  assert.deepEqual(admin.adminFilter("needs_attention"), { engine: "v2", "lc.final.status": null, "lc.stage": "needs_attention" });
  assert.deepEqual(admin.adminFilter("on_hold"), { engine: "v2", "lc.final.status": null, "lc.holdReasons.0": { $exists: true } });
  assert.deepEqual(admin.adminFilter("open", { method: "simple" }), { engine: "v2", "lc.method": "simple", "lc.final.status": null });
  assert.deepEqual(admin.adminFilter("ended"), { engine: "v2", "lc.final.status": { $ne: null } });
  assert.deepEqual(admin.adminFilter("pending"), { engine: "v2", "lc.final.status": null, "lc.stage": "pending" });
  assert.deepEqual(admin.adminFilter("expired"), { engine: "v2", "lc.final.status": "expired" });
  assert.deepEqual(admin.adminFilter("all"), { engine: "v2" });
  assert.ok(admin.ADMIN_FILTERS.includes("needs_attention"));
});

test("admin timeline: every recorded event in order, with readable text", async () => {
  const w = makeWorld();
  const seekerB = w.addSeeker("user-seekerB");
  const a = await send(w);
  const b = await must(w.svc.createSimpleRequest({ seekerUserId: seekerB, body: { donorId: "donor1", bloodGroup: "O+" } }));
  await must(act(w, w.donorUser, a.card.id, "accept"));
  await must(act(w, w.donorUser, b.card.id, "accept"));
  await must(act(w, w.donorUser, a.card.id, "choose"));
  await must(act(w, w.seeker, a.card.id, "confirm_arrangement"));
  const tl = admin.timeline(w.db.events.filter((e) => e.requestId === a.card.id));
  assert.deepEqual(tl.map((e) => e.text), ["Request sent", "Donor accepted", "Donor chose the seeker", "Seeker confirmed the arrangement"]);
  const held = admin.timeline(w.db.events.filter((e) => e.requestId === b.card.id));
  assert.equal(held[held.length - 1].text, "Put on hold: Donor Busy");
  for (let i = 1; i < tl.length; i += 1) assert.ok(tl[i - 1].at <= tl[i].at);
});

test("admin timeline: every action and timer of the engine has a readable name", () => {
  const src = require("fs").readFileSync(require.resolve("../services/requestLifecycle/stateMachine"), "utf8");
  const types = [...src.matchAll(/^    case "([a-z0-9_]+)":/gm)].map((m) => `v2_${m[1]}`);
  assert.ok(types.length > 30);
  for (const type of types) assert.ok(admin.ACTION_TEXT[type], type);
});

test("admin counters: open by stage, On Hold, Needs Attention, ended by exact status", () => {
  const row = (lc) => admin.adminRow({ _id: "x", lc: { final: { status: null }, holdReasons: [], ...lc } });
  const c = admin.counters([
    row({ stage: "pending" }),
    row({ stage: "accepted", holdReasons: ["donor_busy"] }),
    row({ stage: "needs_attention" }),
    row({ stage: "accepted", final: { status: "expired", at: new Date() } }),
  ]);
  assert.deepEqual(c, { open: 3, onHold: 1, needsAttention: 1, byStage: { pending: 1, accepted: 1, needs_attention: 1 }, endedByStatus: { expired: 1 } });
});

test("admin request routes are read-only (View permission); case routes need Handle request cases", () => {
  const router = require("../routes/adminRouter");
  const v2 = router.stack.filter((l) => l.route && l.route.path.startsWith("/v2/"));
  const list = v2.map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  assert.deepEqual(list.slice(0, 3), ["get /v2/requests", "get /v2/requests/:id", "get /v2/counters"]);
  assert.ok(list.slice(3).every((r) => / \/v2\/(cases|restrictions)/.test(r)), list.join());
  const src = require("fs").readFileSync(require.resolve("../routes/adminRouter"), "utf8");
  for (const p of ["/v2/requests\"", "/v2/requests/:id\"", "/v2/counters\""]) {
    const line = src.split("\n").find((l) => l.includes(`"${p}`));
    assert.match(line, /requirePermission\(PERMISSIONS\.VIEW_DONORS_REQUESTS\)/, p);
  }
  for (const l of src.split("\n").filter((x) => /router\.\w+\("\/v2\/(cases|restrictions)/.test(x))) assert.match(l, /, CASES, /, l);
  assert.match(src, /const CASES = requirePermission\(PERMISSIONS\.HANDLE_CASES\)/);
});
