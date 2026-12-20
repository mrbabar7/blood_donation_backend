// Phase 1, Step 3: create a Simple request, edit it, read a card, Accept / Can't Help
// Now / Cancel Request, and requestability across both engines (TB-3).
// In-memory repository and a fake clock: no database.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const requestability = require("../services/requestLifecycle/requestability");
const { createRequestLifecycleService } = require("../services/requestLifecycle/service");
const { FINAL, STAGE } = require("../services/requestLifecycle/statuses");

const H = 3600 * 1000;
const T0 = Date.UTC(2026, 0, 5, 4, 0, 0);

// ------------------------------------------------------------------ fakes
let seq = 0;
const id = (p) => `${p}${(++seq).toString().padStart(4, "0")}`;
const copy = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));

function makeWorld() {
  const db = { donors: [], addresses: [], requests: [], units: [], cards: [], events: [], notes: [], blocks: [], legacyOpen: [], completionBlocked: new Set() };
  const clock = { now: T0 };
  const repo = {
    getDonor: async (donorId) => copy(db.donors.find((d) => d._id === String(donorId))) || null,
    getDonorByUserId: async (userId) => copy(db.donors.find((d) => d.userId === String(userId))) || null,
    isBlockedBetween: async (a, b) => db.blocks.some(([x, y]) => (x === a && y === b) || (x === b && y === a)),
    seekerCompletionBlock: async (s) => (db.completionBlocked.has(s) ? "legacy1" : null),
    getAddress: async (aid, uid) => copy(db.addresses.find((a) => a._id === aid && a.user === uid)) || null,
    getPrimaryAddress: async (uid) => copy(db.addresses.find((a) => a.user === uid && a.isPrimary)) || null,
    findOpenLegacyRequest: async (s, d) => db.legacyOpen.find((r) => r.seekerId === s && r.donorId === String(d)) || null,
    findOpenV2Card: async (s, d) => db.cards.find((c) => c.seekerId === s && c.donorId === String(d) && !c.lc.final.status) || null,
    lastRejectionAt: async (s, d, since) => {
      const hits = db.cards
        .filter((c) => c.seekerId === s && c.donorId === String(d) && c.lc.final.status === FINAL.REJECTED && new Date(c.lc.final.at) > since)
        .map((c) => new Date(c.lc.final.at).getTime());
      return hits.length ? new Date(Math.max(...hits)) : null;
    },
    createRequest: async (doc) => {
      const r = { _id: id("req"), version: 0, ...copy(doc) };
      db.requests.push(r);
      return copy(r);
    },
    getRequest: async (rid) => copy(db.requests.find((r) => r._id === String(rid))) || null,
    casRequest: async (rid, version, set) => {
      const r = db.requests.find((x) => x._id === String(rid) && x.version === version);
      if (!r) return null;
      Object.assign(r, copy(set));
      r.version += 1;
      return copy(r);
    },
    createUnit: async (doc) => {
      const u = { _id: id("unit"), state: "open", attemptCardIds: [], ...copy(doc) };
      db.units.push(u);
      return copy(u);
    },
    getUnit: async (uid) => copy(db.units.find((u) => u._id === uid)),
    addUnitAttempt: async (uid, cid) => db.units.find((u) => u._id === String(uid)).attemptCardIds.push(cid),
    createCard: async (doc) => {
      if (repo.failNextCreateWithDuplicate) {
        repo.failNextCreateWithDuplicate = false;
        const e = new Error("dup");
        e.code = 11000;
        throw e;
      }
      const c = { _id: id("card"), engine: "v2", status: "lifecycle_v2", createdAt: new Date(clock.now), contactRevealedAt: null, ...copy(doc), donorId: String(doc.donorId) };
      db.cards.push(c);
      return copy(c);
    },
    getCard: async (cid) => copy(db.cards.find((c) => c._id === String(cid))) || null,
    casCard: async (cid, version, lc) => {
      if (repo.loseNextCas) {
        repo.loseNextCas = false;
        return null;
      }
      const c = db.cards.find((x) => x._id === String(cid) && (x.lc.version || 0) === version);
      if (!c) return null;
      c.lc = copy(lc);
      return copy(c);
    },
    setOpenCardsLocation: async (rid, loc) =>
      db.cards.filter((c) => c.lc.parentRequestId === String(rid) && !c.lc.final.status).forEach((c) => (c.seekerLocation = copy(loc))),
    listCardsOfRequest: async (rid) => copy(db.cards.filter((c) => c.lc.parentRequestId === String(rid))),
    appendEvent: async (ev) => {
      if (db.events.some((e) => e.eventKey === ev.eventKey)) return false;
      db.events.push(copy(ev));
      return true;
    },
  };
  const inApp = {
    recordOnce: async (n) => {
      if (db.notes.some((x) => x.userId === String(n.userId) && x.eventKey === n.eventKey)) return { created: false };
      db.notes.push({ ...copy(n), userId: String(n.userId) });
      return { created: true };
    },
  };
  const svc = createRequestLifecycleService({ repo, inApp, clock: () => new Date(clock.now) });

  // people
  const seeker = "user-seeker";
  const donorUser = "user-donor";
  db.addresses.push({ _id: "addr1", user: seeker, isPrimary: true, fullName: "Ali", phone: "0300-1111111", province: "Punjab", city: "Lahore", addressLine: "12 Mall Road" });
  db.addresses.push({ _id: "addr2", user: seeker, isPrimary: false, fullName: "Ali", phone: "0300-1111111", province: "Sindh", city: "Karachi", addressLine: "5 Clifton" });
  db.donors.push({ _id: "donor1", userId: donorUser, fullName: "Bilal", bloodType: "O+", mobileNumber: "0311-2222222", isAvailable: true, availabilitySwitch: null, nextAvailableDate: null, isSuspended: false, activeDonationRequestId: null, commitmentCardId: null, acceptBlockedUntil: null });
  return { db, repo, svc, clock, seeker, donorUser, advance: (h) => (clock.now += h * H) };
}

const create = (w, body = {}) => w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+", ...body } });
const act = (w, userId, cardId, action, body) => w.svc.act({ userId, cardId, action, body });
const names = (card) => card.allowedActions.map((a) => a.action);

// ------------------------------------------------------------------ requestability (pure)
test("requestability: each refusal, in order, across both engines", () => {
  const now = new Date(T0);
  const donor = { _id: "d", userId: "du", isAvailable: true, availabilitySwitch: null };
  const base = { donor, seekerUserId: "su" };
  const ev = (f, d = {}) => requestability.evaluate({ ...base, ...f, donor: { ...donor, ...d } }, now);
  assert.deepEqual(requestability.evaluate({ donor: null, seekerUserId: "su" }, now).code, "DONOR_NOT_FOUND");
  assert.equal(ev({ seekerUserId: "du" }).code, "SELF_REQUEST");
  assert.equal(ev({ blocked: true }).code, "BLOCKED");
  assert.equal(ev({}, { isSuspended: true }).code, "DONOR_SUSPENDED");
  assert.equal(ev({ seekerCompletionBlock: "x" }).code, "SEEKER_BLOCKED");
  assert.equal(ev({}, { activeDonationRequestId: "legacy" }).code, "DONOR_COMMITTED"); // legacy mutex
  assert.equal(ev({}, { commitmentCardId: "v2" }).code, "DONOR_COMMITTED"); // new Lock
  const resting = ev({}, { isAvailable: false, nextAvailableDate: new Date(T0 + 5 * 24 * H) });
  assert.equal(resting.code, "DONOR_RESTING");
  assert.equal(resting.until.toISOString(), new Date(T0 + 5 * 24 * H).toISOString());
  assert.equal(ev({}, { availabilitySwitch: false }).code, "DONOR_UNAVAILABLE");
  assert.equal(ev({}, { availabilitySwitch: null, isAvailable: false }).code, "DONOR_UNAVAILABLE");
  assert.equal(ev({}, { acceptBlockedUntil: new Date(T0 + H) }).code, "DONOR_RESTRICTED");
  assert.equal(ev({}, { acceptBlockedUntil: new Date(T0 - H) }).ok, true);
  assert.equal(ev({ openLegacyRequest: { _id: "l" } }).code, "ALREADY_REQUESTED");
  assert.equal(ev({ openV2Card: { _id: "c" } }).code, "ALREADY_REQUESTED");
  const blocked = ev({ lastRejectionAt: new Date(T0 - 23 * H) });
  assert.equal(blocked.code, "REJECTION_BLOCK");
  assert.equal(blocked.until.toISOString(), new Date(T0 + H).toISOString());
  assert.equal(ev({ lastRejectionAt: new Date(T0 - 24 * H) }).ok, true);
  assert.equal(ev({}).ok, true);
  // a committed donor is refused before any other donor state is considered
  assert.equal(ev({ openV2Card: { _id: "c" } }, { commitmentCardId: "v2", availabilitySwitch: false }).code, "DONOR_COMMITTED");
});

// ------------------------------------------------------------------ create
test("create: Simple request with its own Unit and a Pending card to the donor", async () => {
  const w = makeWorld();
  const r = await create(w, { notes: "Ward 3", validity: { hours: 72 } });
  assert.equal(r.ok, true);
  assert.equal(r.status, 201);
  assert.equal(w.db.requests.length, 1);
  assert.equal(w.db.units.length, 1);
  assert.equal(w.db.cards.length, 1);
  const stored = w.db.cards[0];
  assert.equal(stored.status, "lifecycle_v2");
  assert.equal(stored.engine, "v2");
  assert.equal(stored.lc.unitId, w.db.units[0]._id);
  assert.deepEqual(w.db.units[0].attemptCardIds, [stored._id]);
  assert.equal(r.card.stage, STAGE.PENDING);
  assert.equal(r.card.role, "seeker");
  assert.equal(r.card.notes, "Ward 3");
  assert.equal(r.card.deadline.at, new Date(T0 + 72 * H).toISOString());
  assert.equal(r.card.deadline.pktTime, "9:00 AM");
  assert.deepEqual(names(r.card), ["cancel_request"]);
  // the seeker's primary address is the default location (Q-DISC-3)
  assert.equal(r.card.location.city, "Lahore");
  assert.equal(r.card.location.addressLine, "12 Mall Road");
  // history and the donor's In-App notice
  assert.equal(w.db.events[0].type, "v2_created");
  assert.equal(w.db.notes.length, 1);
  assert.equal(w.db.notes[0].userId, w.donorUser);
});

test("create: validity choices, Unlimited, a chosen address, or typed location", async () => {
  for (const hours of [24, 48, 168]) assert.equal((await create(makeWorld(), { validity: { hours } })).ok, true);
  for (const hours of [12, 36, 200, "x"]) assert.equal((await create(makeWorld(), { validity: { hours } })).code, "INVALID_VALIDITY");
  const u = await create(makeWorld(), { validity: { unlimited: true } });
  assert.equal(u.card.deadline, null);
  assert.equal(u.card.validity.unlimited, true);
  assert.equal((await create(makeWorld(), { addressId: "addr2" })).card.location.city, "Karachi");
  assert.equal((await create(makeWorld(), { addressId: "nope" })).code, "ADDRESS_REQUIRED");
  const typed = await create(makeWorld(), {
    seekerName: "Ali",
    seekerPhone: "0300",
    location: { province: "KP", city: "Peshawar", addressLine: "Saddar" },
  });
  assert.equal(typed.card.location.city, "Peshawar");
  const w = makeWorld();
  w.db.addresses.length = 0;
  assert.equal((await create(w)).code, "ADDRESS_REQUIRED");
});

test("create: input refusals", async () => {
  assert.equal((await create(makeWorld(), { bloodGroup: "Z+" })).code, "INVALID_BLOOD_GROUP");
  assert.equal((await create(makeWorld(), { method: "streak" })).code, "METHOD_NOT_AVAILABLE");
  assert.equal((await create(makeWorld(), { notes: "x".repeat(1001) })).code, "NOTES_TOO_LONG");
  assert.equal((await create(makeWorld(), { donorId: undefined })).code, "DONOR_REQUIRED");
  assert.equal((await create(makeWorld(), { donorId: "ghost" })).code, "DONOR_NOT_FOUND");
});

test("create: duplicate refused for an open card of either engine (D-3); a race gives 409", async () => {
  const w = makeWorld();
  assert.equal((await create(w)).ok, true);
  const dup = await create(w);
  assert.equal(dup.status, 409);
  assert.equal(dup.code, "ALREADY_REQUESTED");
  assert.equal(w.db.cards.length, 1);

  const w2 = makeWorld();
  w2.db.legacyOpen.push({ seekerId: w2.seeker, donorId: "donor1", _id: "legacy" });
  assert.equal((await create(w2)).code, "ALREADY_REQUESTED");

  const w3 = makeWorld();
  w3.repo.failNextCreateWithDuplicate = true;
  const raced = await create(w3);
  assert.equal(raced.status, 409);
  assert.equal(raced.code, "ALREADY_REQUESTED");
});

test("create: committed donor refused for either engine's Lock (TB-3)", async () => {
  const w = makeWorld();
  w.db.donors[0].activeDonationRequestId = "legacy-req";
  assert.equal((await create(w)).code, "DONOR_COMMITTED");
  w.db.donors[0].activeDonationRequestId = null;
  w.db.donors[0].commitmentCardId = "v2-card";
  assert.equal((await create(w)).code, "DONOR_COMMITTED");
});

// ------------------------------------------------------------------ respond
test("Accept: donor accepts, seeker notified once, chat opens, contact stays hidden", async () => {
  const w = makeWorld();
  const { card } = await create(w);
  const donorView = await w.svc.getCard({ userId: w.donorUser, cardId: card.id });
  assert.equal(donorView.card.role, "donor");
  assert.deepEqual(names(donorView.card), ["accept", "cant_help_now"]);
  // no seeker phone or full address for the donor before Arrangement Confirmed
  assert.equal(donorView.card.seeker.phone, "");
  assert.equal(donorView.card.location.addressLine, "");
  assert.equal(donorView.card.location.city, "Lahore");
  // and no donor phone for the seeker
  assert.equal(card.donor.phone, "");

  w.advance(1);
  const r = await act(w, w.donorUser, card.id, "accept", { version: 0 });
  assert.equal(r.ok, true);
  assert.equal(r.card.stage, STAGE.ACCEPTED);
  assert.equal(r.card.chatState, "open");
  assert.equal(r.card.deadline.kind, "post_accept");
  assert.equal(r.card.deadline.at, new Date(T0 + 24 * H).toISOString()); // max(A+12h, min(A+24h, T1))
  // only served actions are offered (Choose arrives in Step 4)
  assert.deepEqual(names(r.card), ["cant_help_now"]);
  const toSeeker = w.db.notes.filter((n) => n.userId === w.seeker);
  assert.equal(toSeeker.length, 1);
  assert.equal(w.db.events.at(-1).type, "v2_accept");
});

test("stale taps: an old version, a repeated action, or a lost compare-and-set give 'This request has changed'", async () => {
  const w = makeWorld();
  const { card } = await create(w);
  assert.equal((await act(w, w.donorUser, card.id, "accept", { version: 0 })).ok, true);
  const again = await act(w, w.donorUser, card.id, "accept", { version: 0 });
  assert.equal(again.status, 409);
  assert.equal(again.code, "REQUEST_CHANGED");
  assert.equal(again.card.stage, STAGE.ACCEPTED); // the live state comes back
  const noVersion = await act(w, w.donorUser, card.id, "accept");
  assert.equal(noVersion.code, "REQUEST_CHANGED");

  const w2 = makeWorld();
  const c2 = (await create(w2)).card;
  w2.repo.loseNextCas = true;
  const lost = await act(w2, w2.donorUser, c2.id, "accept");
  assert.equal(lost.code, "REQUEST_CHANGED");
  assert.equal(w2.db.notes.filter((n) => n.userId === w2.seeker).length, 0); // nothing sent
});

test("authorization: role and stage decide; outsiders get 404", async () => {
  const w = makeWorld();
  const { card } = await create(w);
  assert.equal((await act(w, w.seeker, card.id, "accept")).code, "REQUEST_CHANGED");
  assert.equal((await act(w, w.donorUser, card.id, "cancel_request")).code, "REQUEST_CHANGED");
  assert.equal((await act(w, "stranger", card.id, "accept")).status, 404);
  assert.equal((await w.svc.getCard({ userId: "stranger", cardId: card.id })).status, 404);
  assert.equal((await act(w, w.donorUser, card.id, "choose")).code, "UNKNOWN_ACTION"); // not served yet
  assert.equal((await act(w, w.donorUser, "missing", "accept")).status, 404);
});

test("Accept refused for a suspended or restricted donor", async () => {
  const w = makeWorld();
  const { card } = await create(w);
  w.db.donors[0].acceptBlockedUntil = new Date(T0 + 2 * H);
  assert.equal((await act(w, w.donorUser, card.id, "accept")).code, "DONOR_RESTRICTED");
  w.db.donors[0].acceptBlockedUntil = null;
  w.db.donors[0].isSuspended = true;
  assert.equal((await act(w, w.donorUser, card.id, "accept")).code, "DONOR_SUSPENDED");
});

test("Can't Help Now on Pending: Rejected with a 24h block, then requestable again", async () => {
  const w = makeWorld();
  const { card } = await create(w);
  w.advance(2);
  const r = await act(w, w.donorUser, card.id, "cant_help_now", { reason: "Travelling" });
  assert.equal(r.card.final.status, FINAL.REJECTED);
  assert.deepEqual(r.next, ["find_another_donor"]);
  assert.equal(w.db.cards[0].lc.final.cause, "Travelling"); // reason kept in history only
  assert.equal(w.db.cards[0].lc.final.byUserId, w.donorUser);
  w.advance(23);
  const blocked = await create(w);
  assert.equal(blocked.code, "REJECTION_BLOCK");
  assert.equal(new Date(blocked.until).getTime(), T0 + 26 * H);
  w.advance(1);
  assert.equal((await create(w)).ok, true);
});

test("Can't Help Now after Accept: Withdrawn with no block", async () => {
  const w = makeWorld();
  const { card } = await create(w);
  await act(w, w.donorUser, card.id, "accept");
  const r = await act(w, w.donorUser, card.id, "cant_help_now");
  assert.equal(r.card.final.status, FINAL.WITHDRAWN);
  assert.equal(r.card.chatState, "read_only");
  assert.equal((await create(w)).ok, true); // no block
});

test("Cancel Request: Cancelled by Seeker, donor notified, pair free again", async () => {
  const w = makeWorld();
  const { card } = await create(w);
  const r = await act(w, w.seeker, card.id, "cancel_request");
  assert.equal(r.card.final.status, FINAL.CANCELLED_BY_SEEKER);
  assert.deepEqual(r.card.allowedActions, []);
  assert.equal(w.db.notes.filter((n) => n.userId === w.donorUser).length, 2); // received + cancelled
  assert.equal((await create(w)).ok, true);
});

// ------------------------------------------------------------------ edit (RL-77)
test("edit: notes and location only; never the blood group", async () => {
  const w = makeWorld();
  const { request, card } = await create(w);
  const r = await w.svc.editRequest({ seekerUserId: w.seeker, requestId: request.id, body: { notes: "Bed 7", addressId: "addr2" } });
  assert.equal(r.ok, true);
  assert.equal(r.request.notes, "Bed 7");
  assert.equal(w.db.cards[0].seekerLocation.city, "Karachi"); // reaches the open card
  assert.equal((await w.svc.getCard({ userId: w.seeker, cardId: card.id })).card.notes, "Bed 7");
  const bg = await w.svc.editRequest({ seekerUserId: w.seeker, requestId: request.id, body: { bloodGroup: "A+" } });
  assert.equal(bg.code, "FIELD_NOT_EDITABLE");
  assert.deepEqual(bg.fields, ["bloodGroup"]);
  assert.equal((await w.svc.editRequest({ seekerUserId: w.seeker, requestId: request.id, body: { notes: "x", version: 0 } })).code, "REQUEST_CHANGED");
  assert.equal((await w.svc.editRequest({ seekerUserId: w.seeker, requestId: request.id, body: {} })).code, "NOTHING_TO_EDIT");
  assert.equal((await w.svc.editRequest({ seekerUserId: w.donorUser, requestId: request.id, body: { notes: "x" } })).status, 404);
});

test("edit: refused once every card of the request is final", async () => {
  const w = makeWorld();
  const { request, card } = await create(w);
  await act(w, w.seeker, card.id, "cancel_request");
  assert.equal((await w.svc.editRequest({ seekerUserId: w.seeker, requestId: request.id, body: { notes: "x" } })).code, "REQUEST_CHANGED");
});

// ------------------------------------------------------------------ HTTP layer
test("controller maps service answers to HTTP", async () => {
  const controller = require("../controllers/requestLifecycleController");
  const calls = [];
  controller.__setService({
    act: async (a) => (calls.push(a), { ok: false, status: 409, code: "REQUEST_CHANGED", card: { id: "c" } }),
    createSimpleRequest: async () => ({ ok: true, status: 201, card: { id: "c" } }),
    getCard: async () => {
      throw new Error("boom");
    },
  });
  const res = () => {
    const r = { code: null, body: null };
    r.status = (c) => ((r.code = c), r);
    r.json = (b) => ((r.body = b), r);
    return r;
  };
  const user = { id: "507f1f77bcf86cd799439011" };
  let out = res();
  await controller.act({ user, params: { id: "507f1f77bcf86cd799439012", action: "accept" }, body: { version: 1 } }, out);
  assert.equal(out.code, 409);
  assert.deepEqual(out.body, { success: false, code: "REQUEST_CHANGED", message: "This request has changed.", card: { id: "c" } });
  assert.equal(calls[0].action, "accept");
  out = res();
  await controller.act({ user, params: { id: "bad", action: "accept" }, body: {} }, out);
  assert.equal(out.code, 404);
  out = res();
  await controller.createRequest({ user, body: { donorId: "507f1f77bcf86cd799439013" } }, out);
  assert.equal(out.code, 201);
  assert.equal(out.body.success, true);
  out = res();
  await controller.getCard({ user, params: { id: "507f1f77bcf86cd799439012" } }, out);
  assert.equal(out.code, 500);
  assert.equal(out.body.code, "SERVER_ERROR");
  controller.__setService(null);
});

test("every new route sits behind sign-in and the switch; mutations need an Idempotency-Key", () => {
  const router = require("../routes/requestLifecycleRouter");
  const routes = router.stack.filter((l) => l.route).map((l) => ({ path: l.route.path, methods: Object.keys(l.route.methods), names: l.route.stack.map((s) => s.name) }));
  for (const r of routes) {
    if (r.path === "/engine") continue;
    assert.equal(r.names[0], "protect", r.path);
    assert.equal(r.names[1], "requireLifecycleV2", r.path);
    if (r.methods.includes("post")) assert.equal(r.names[2], "idempotency", r.path);
  }
  assert.deepEqual(routes.map((r) => r.path).sort(), ["/cards/:id", "/cards/:id/actions/:action", "/engine", "/requests", "/requests/:id"]);
});

test("a card built by the service validates against the DonationRequest model", () => {
  const mongoose = require("mongoose");
  const { DonationRequest, Donor } = require("../models/formModel");
  const sm = require("../services/requestLifecycle/stateMachine");
  const oid = () => new mongoose.Types.ObjectId();
  const lc = sm.newSimpleCard({ parentRequestId: oid(), unitId: oid(), validity: { hours: 48 }, now: new Date(T0) });
  const doc = new DonationRequest({
    seekerId: oid(),
    donorId: oid(),
    requestedBloodType: "O+",
    seekerName: "Ali",
    seekerPhone: "0300",
    seekerLocation: { province: "Punjab", city: "Lahore", addressLine: "12 Mall Road" },
    engine: "v2",
    status: "lifecycle_v2",
    v2OpenPair: "a:b",
    lc,
  });
  assert.equal(doc.validateSync(), undefined);
  assert.equal(doc.lc.deadline.kind, "t1");
  assert.equal(doc.lc.validity.hours, 48);
  // the open-pair key is unique while present (D-3 race guard)
  const idx = DonationRequest.schema.indexes().find(([f]) => f.v2OpenPair === 1);
  assert.equal(idx[1].unique, true);
  // the new Lock is server-managed: a client save cannot set it
  const d = new Donor({ userId: oid(), fullName: "B", age: 30, gender: "m", bloodType: "O+", mobileNumber: "1", province: "P", district: "Lahore" });
  assert.equal(d.commitmentCardId, null);
  assert.equal(Donor.schema.path("commitmentCardId").instance, "ObjectId");
});
