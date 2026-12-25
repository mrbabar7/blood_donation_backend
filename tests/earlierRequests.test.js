// Requests made before the Request Lifecycle: read-only history, never in the way of a
// new request, never deleted. "Hide from My List" (D-3) for every finished request.
// The previous endpoints answer "please update". In-memory world, no database.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { DonationRequest } = require("../models/formModel");
const E = require("../services/requestLifecycle/earlierRequests");
const { FINALS } = require("../services/requestLifecycle/statuses");
const admin = require("../services/requestLifecycle/adminView");
const gate = require("../middlewares/requestActionVersionGate");
const { makeWorld } = require("./helpers/lifecycleWorld");

const OLD = DonationRequest.schema.path("status").enumValues.filter((s) => s !== "lifecycle_v2");
const AT = "2026-11-02T08:00:00.000Z";
const row = (w, status, extra = {}) => {
  const r = {
    _id: `old_${status}`, status, seekerId: w.seeker, donorId: "donor1", requestedBloodType: "O+", seekerName: "Ayesha", seekerPhone: "0300-1111111",
    seekerLocation: { province: "Punjab", city: "Lahore", addressLine: "House 12" }, createdAt: "2026-11-01T08:00:00.000Z", updatedAt: AT, ...extra,
  };
  w.db.earlier.push(r);
  return r;
};
const list = (w, userId, query) => w.svc.listCards({ userId, query: { limit: 50, ...query } });

test("every old status has a name; only the five clear ones get an approved status", () => {
  assert.equal(OLD.length, 15);
  for (const status of OLD) {
    const key = E.statusKeyOf({ status });
    assert.ok(FINALS.includes(key) || key === E.CLOSED, status);
    assert.notEqual(E.statusNameOf({ status }), status);
  }
  assert.deepEqual(Object.keys(E.FINAL_OF).sort(), ["auto_released", "cancelled_by_seeker", "completed", "expired", "rejected"]);
  for (const status of ["pending", "accepted", "locked", "on_hold", "donation_agreed", "released", "donor_unable", "reported"]) assert.equal(E.statusKeyOf({ status }), E.CLOSED);
  assert.equal(E.statusKeyOf({ engine: "v2", lc: { stage: "accepted", final: { status: null } } }), "accepted");
  assert.equal(E.statusNameOf({ engine: "v2", lc: { stage: "accepted", final: { status: "expired" } } }), "Expired");
});

test("both people see old requests in History, newest end first, and never in Active or on Home as open", async () => {
  const w = makeWorld();
  for (const s of OLD) row(w, s);
  w.db.earlier.find((r) => r.status === "completed").completedAt = "2026-11-20T08:00:00.000Z";
  for (const [userId, role] of [[w.seeker, "seeker"], [w.donorUser, "donor"]]) {
    const h = await list(w, userId, { role, tab: "history" });
    assert.equal(h.total, OLD.length, role);
    assert.deepEqual(h.tabs, { active: 0, history: OLD.length });
    assert.equal(h.items[0].final.status, "completed_seeker_confirmed");
    for (const v of h.items) {
      assert.equal(v.earlier, true);
      assert.deepEqual(v.allowedActions, []);
      assert.equal(v.needsYou, false);
      assert.equal(v.kind, "card");
    }
    // "Closed" belongs to no filter group: it is only under All
    const chips = Object.fromEntries(h.chips.map((c) => [c.chip, c.count]));
    assert.deepEqual(chips, { all: 15, completed: 1, cancelled_ended: 1, declined_released: 1, timed_out: 1, filled_elsewhere: 1 });
    const home = await w.svc.home({ userId, role });
    assert.equal(home.activeCount, 0);
    assert.equal(home.completedCount, 1);
  }
  assert.equal((await list(w, w.seeker, { role: "seeker", tab: "history", q: "lahore" })).total, 15);
});

test("the request screen opens an old request for its two people only, with no contact details to the other side", async () => {
  const w = makeWorld();
  const r = row(w, "donation_agreed", { contactRevealedAt: null });
  const donorSees = (await w.svc.getCard({ userId: w.donorUser, cardId: r._id })).card;
  assert.equal(donorSees.final.status, E.CLOSED);
  assert.equal(donorSees.chatState, "read_only");
  assert.ok(!/0300-1111111|House 12/.test(JSON.stringify(donorSees)));
  const seekerSees = (await w.svc.getCard({ userId: w.seeker, cardId: r._id })).card;
  assert.equal(seekerSees.donor.phone, "");
  assert.ok(seekerSees.donor.name);
  assert.equal((await w.svc.getCard({ userId: "stranger", cardId: r._id })).code, "NOT_FOUND");
  for (const action of ["accept", "choose", "mark_complete"]) assert.equal((await w.svc.act({ userId: w.donorUser, cardId: r._id, action })).ok, false);
  assert.equal(w.db.earlier[0].status, "donation_agreed", "nothing changes it");
});

test("old and new requests share one History", async () => {
  const w = makeWorld();
  row(w, "completed");
  const { card } = await w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+" } });
  await w.svc.act({ userId: w.seeker, cardId: card.id, action: "cancel_request" });
  const h = await list(w, w.seeker, { role: "seeker", tab: "history" });
  assert.deepEqual(h.items.map((v) => [v.earlier || false, v.final.status]), [[false, "cancelled_by_seeker"], [true, "completed_seeker_confirmed"]].sort((a, b) => (w.clock.now > Date.parse(AT) ? 0 : a[0] ? -1 : 1)));
});

test("Hide from My List: own list only, finished only, recorded, nothing deleted", async () => {
  const w = makeWorld();
  const old = row(w, "rejected");
  const { card } = await w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+" } });
  assert.equal((await w.svc.hideFromMyList({ userId: w.seeker, cardId: card.id })).code, "REQUEST_STILL_ACTIVE");
  await w.svc.act({ userId: w.donorUser, cardId: card.id, action: "cant_help_now" });
  assert.equal((await w.svc.hideFromMyList({ userId: "stranger", cardId: card.id })).code, "NOT_FOUND");
  assert.equal((await w.svc.hideFromMyList({ userId: w.seeker, cardId: "nope" })).code, "NOT_FOUND");
  const before = w.db.cards.length;
  for (const id of [card.id, old._id]) assert.equal((await w.svc.hideFromMyList({ userId: w.seeker, cardId: id })).ok, true);
  assert.equal((await list(w, w.seeker, { role: "seeker", tab: "history" })).total, 0);
  assert.equal((await list(w, w.donorUser, { role: "donor", tab: "history" })).total, 2, "the donor's list is unaffected");
  assert.equal(w.db.cards.length, before);
  assert.deepEqual(w.db.events.filter((e) => e.type === "hidden_from_list").map((e) => e.actorRole), ["seeker", "seeker"]);
  assert.equal((await w.svc.getCard({ userId: w.seeker, cardId: card.id })).ok, true, "a link to it still opens");
});

test("Admin: old requests have their own filter, keep their stored status and show their recorded steps", () => {
  assert.deepEqual(admin.adminFilter("earlier"), { engine: { $ne: "v2" } });
  const w = makeWorld();
  const r = row(w, "donation_agreed", { lockedAt: "2026-11-01T09:00:00.000Z", donationStartedAt: "2026-11-01T10:00:00.000Z" });
  const v = admin.adminRow(r, { fullName: "Bilal" });
  assert.deepEqual([v.engine, v.statusName, v.earlierStatus, v.donor.name, v.needsAttention], ["earlier", "Closed", "donation_agreed", "Bilal", false]);
  assert.ok(!/0300|House 12/.test(JSON.stringify(v)));
  assert.deepEqual(admin.earlierTimeline(r).map((e) => e.text), ["Request sent", "Seeker locked the donor", "Donor started the donation"]);
});

// ------------------------------------------------------------------ previous endpoints
const table = (router) =>
  Object.fromEntries(router.stack.filter((l) => l.route).flatMap((l) => Object.keys(l.route.methods).map((m) => [`${m.toUpperCase()} ${l.route.path}`, l.route.stack.map((s) => s.name)])));

test("the previous request endpoints need sign-in and only ask to update; everything else stays", () => {
  const seeker = table(require("../routes/seekerRouter"));
  const donor = table(require("../routes/donorRoutes"));
  for (const k of ["POST /send-request/:donorId", "DELETE /cancel-request/:donorId", "POST /complete", "GET /my-requests", "GET /my-requests/counts", "POST /requests/:requestId/:action"])
    assert.deepEqual(seeker[k], ["protect", "retiredRequestEndpoint"], k);
  for (const k of ["GET /my-requests", "PUT /accept/:requestId", "PUT /reject/:requestId", "PUT /mark-donated/:requestId", "PUT /start-donation/:requestId", "PUT /cannot-donate/:requestId"])
    assert.deepEqual(donor[k], ["protect", "retiredRequestEndpoint"], k);
  for (const k of ["GET /search", "GET /nearby-donors", "GET /hero/search", "GET /details/:donorId", "POST /donors/:donorId/notify-available"]) assert.ok(seeker[k], k);
  for (const k of ["GET /requests/:requestId/context", "GET /notifications/get-all", "GET /respond-email/:requestId/:action", "PUT /update-profile", "GET /verify/:donorId"]) assert.ok(donor[k], k);
});

test("a retired endpoint answers 426 UPDATE_REQUIRED with the right store link, also when settings can't be read", async () => {
  const res = () => ({ code: 0, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
  const g = gate.createGate({ loadSettings: async () => ({ playStoreUrl: "https://play.example/app" }), env: {} });
  let out = res();
  await g.retired({ headers: { "user-agent": "okhttp/4.12.0" } }, out);
  assert.equal(out.code, 426);
  assert.equal(out.body.code, "UPDATE_REQUIRED");
  assert.equal(out.body.updateUrl, "https://play.example/app");
  out = res();
  await gate.createGate({ loadSettings: async () => { throw new Error("db down"); }, env: {} }).retired({ headers: {} }, out);
  assert.equal(out.code, 426);
});

test("the Request Lifecycle has no on/off switch", () => {
  const root = path.join(__dirname, "..");
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (["node_modules", "tests", ".git"].includes(e.name) ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith(".js") ? [path.join(d, e.name)] : []));
  for (const f of walk(root)) assert.doesNotMatch(fs.readFileSync(f, "utf8"), /REQUEST_LIFECYCLE_V2|isLifecycleV2Enabled/, f);
});
