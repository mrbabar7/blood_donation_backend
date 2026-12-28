// Phase 1, Step 3: create a Simple request, edit it, read a card, Accept / Can't Help
// Now / Cancel Request, and requestability across both engines (TB-3).
// In-memory repository and a fake clock: no database.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const requestability = require("../services/requestLifecycle/requestability");
const { FINAL, STAGE } = require("../services/requestLifecycle/statuses");


const { makeWorld, T0, H } = require("./helpers/lifecycleWorld");

const create = (w, body = {}) => w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+", ...body } });
const act = (w, userId, cardId, action, body) => w.svc.act({ userId, cardId, action, body });
const names = (card) => card.allowedActions.map((a) => a.action);

// ------------------------------------------------------------------ requestability (pure)
test("requestability: each refusal, in order", () => {
  const now = new Date(T0);
  const donor = { _id: "d", userId: "du", isAvailable: true, availabilitySwitch: null };
  const base = { donor, seekerUserId: "su" };
  const ev = (f, d = {}) => requestability.evaluate({ ...base, ...f, donor: { ...donor, ...d } }, now);
  assert.deepEqual(requestability.evaluate({ donor: null, seekerUserId: "su" }, now).code, "DONOR_NOT_FOUND");
  assert.equal(ev({ seekerUserId: "du" }).code, "SELF_REQUEST");
  assert.equal(ev({ blocked: true }).code, "BLOCKED");
  assert.equal(ev({}, { isSuspended: true }).code, "DONOR_SUSPENDED");
  assert.equal(ev({}, { commitmentCardId: "v2" }).code, "DONOR_COMMITTED");
  const resting = ev({}, { isAvailable: false, nextAvailableDate: new Date(T0 + 5 * 24 * H) });
  assert.equal(resting.code, "DONOR_RESTING");
  assert.equal(resting.until.toISOString(), new Date(T0 + 5 * 24 * H).toISOString());
  assert.equal(ev({}, { availabilitySwitch: false }).code, "DONOR_UNAVAILABLE");
  assert.equal(ev({}, { availabilitySwitch: null, isAvailable: false }).code, "DONOR_UNAVAILABLE");
  assert.equal(ev({}, { requestRestrictedUntil: new Date(T0 + H) }).code, "DONOR_RESTRICTED");
  assert.equal(ev({}, { requestRestrictedUntil: new Date(T0 - H) }).ok, true);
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
  // In-App to both parties (Q-NOT-1): the donor's notice and the seeker's own record
  assert.deepEqual(w.db.notes.map((n) => n.userId).sort(), [w.donorUser, w.seeker].sort());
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
  assert.equal((await create(makeWorld(), { method: "unknown" })).code, "METHOD_NOT_AVAILABLE");
  assert.equal((await create(makeWorld(), { notes: "x".repeat(1001) })).code, "NOTES_TOO_LONG");
  assert.equal((await create(makeWorld(), { donorId: undefined })).code, "DONOR_REQUIRED");
  assert.equal((await create(makeWorld(), { donorId: "ghost" })).code, "DONOR_NOT_FOUND");
});

test("create: duplicate refused while a card is open (D-3); a race gives 409", async () => {
  const w = makeWorld();
  assert.equal((await create(w)).ok, true);
  const dup = await create(w);
  assert.equal(dup.status, 409);
  assert.equal(dup.code, "ALREADY_REQUESTED");
  assert.equal(w.db.cards.length, 1);

  const w3 = makeWorld();
  w3.repo.failNextCreateWithDuplicate = true;
  const raced = await create(w3);
  assert.equal(raced.status, 409);
  assert.equal(raced.code, "ALREADY_REQUESTED");
});

test("create: a committed donor is refused", async () => {
  const w = makeWorld();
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
  // no full address for the donor before Arrangement Confirmed
  assert.equal(donorView.card.location.addressLine, "");
  assert.equal(donorView.card.location.city, "Lahore");
  // and never a phone number on either side
  assert.doesNotMatch(JSON.stringify([donorView.card, card]), /"phone"/);

  w.advance(1);
  const r = await act(w, w.donorUser, card.id, "accept", { version: 0 });
  assert.equal(r.ok, true);
  assert.equal(r.card.stage, STAGE.ACCEPTED);
  assert.equal(r.card.chatState, "open");
  assert.equal(r.card.deadline.kind, "post_accept");
  assert.equal(r.card.deadline.at, new Date(T0 + 24 * H).toISOString()); // max(A+12h, min(A+24h, T1))
  // only served actions are offered
  assert.deepEqual(names(r.card), ["choose", "cant_help_now"]);
  const accepted = w.db.notes.filter((n) => n.eventKey.includes(":accepted:"));
  assert.deepEqual(accepted.map((n) => n.userId).sort(), [w.donorUser, w.seeker].sort()); // once each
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
  assert.equal(w2.db.notes.filter((n) => n.eventKey.includes(":accepted:")).length, 0); // nothing sent
});

test("authorization: role and stage decide; outsiders get 404", async () => {
  const w = makeWorld();
  const { card } = await create(w);
  assert.equal((await act(w, w.seeker, card.id, "accept")).code, "REQUEST_CHANGED");
  assert.equal((await act(w, w.donorUser, card.id, "cancel_request")).code, "REQUEST_CHANGED");
  assert.equal((await act(w, "stranger", card.id, "accept")).status, 404);
  assert.equal((await w.svc.getCard({ userId: "stranger", cardId: card.id })).status, 404);
  assert.equal((await act(w, w.donorUser, card.id, "teleport")).code, "UNKNOWN_ACTION");
  assert.equal((await act(w, w.donorUser, "missing", "accept")).status, 404);
});

test("Accept refused for a suspended donor", async () => {
  const w = makeWorld();
  const { card } = await create(w);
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
  assert.equal(w.db.cards[0].lc.final.cause, "Travelling"); // kept in history; changes nothing else
  const seen = (await w.svc.getCard({ userId: w.seeker, cardId: card.id })).card;
  assert.equal(seen.final.reason, "Travelling");
  assert.equal(seen.unitOpen, true); // Find Another Donor is offered while the Unit needs one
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
  const seen = (await w.svc.getCard({ userId: w.seeker, cardId: card.id })).card;
  assert.equal(seen.notes, "Bed 7");
  // The edit screen gets the request version and the chosen address; donors never see it
  assert.deepEqual(seen.requestEdit, { version: r.request.version, addressId: "addr2" });
  assert.equal((await w.svc.getCard({ userId: w.donorUser, cardId: card.id })).card.requestEdit, null);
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

test("every route needs sign-in; mutations check the app version and need an Idempotency-Key", () => {
  const router = require("../routes/requestLifecycleRouter");
  const routes = router.stack.filter((l) => l.route).map((l) => ({ path: l.route.path, methods: Object.keys(l.route.methods), names: l.route.stack.map((s) => s.name) }));
  for (const r of routes) {
    assert.equal(r.names[0], "protect", r.path);
    assert.equal(r.names.includes("requireSupportedAppVersion"), !r.methods.includes("get"), r.path);
    if (r.methods.includes("post")) assert.equal(r.names[2], "idempotency", r.path);
  }
  // Routes that contact a donor have a guard after the idempotency check, so a repeat never counts
  const limited = routes.filter((r) => r.names[2] === "idempotency" && r.names[3] === "<anonymous>" && r.names.length === 5).map((r) => r.path);
  assert.deepEqual(limited.sort(), ["/appointments/:id/units/:unitId/donor", "/campaigns/:id/units/:unitId/donor", "/requests", "/requests/:id/donors"]);
  assert.deepEqual(routes.map((r) => r.path).sort(), ["/cards", "/cards/:id", "/cards/:id/actions/:action", "/cards/:id/appeal", "/cards/:id/evidence", "/cards/:id/hide", "/cards/:id/problem-report", "/cards/:id/rating", "/donor/release-all", "/home", "/requests", "/requests/:id", "/requests/:id/donors", "/send-limit", "/restrictions", "/restrictions/:id/appeal", "/campaigns/:id", "/campaigns/:id/actions/:action", "/campaigns/:id/units/:unitId/donor", "/suggestions", "/appointments/:id", "/appointments/:id/date", "/appointments/:id/units/:unitId/donor"].sort());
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

test("distance between the donor and the request (UI/UX G.5): both sides of a live card, never the coordinates", async () => {
  const { makeWorld } = require("./helpers/lifecycleWorld");
  const w = makeWorld();
  const d = w.db.donors[0];
  const seen = async (user, id) => (await w.svc.getCard({ userId: user, cardId: id })).card;
  const send = (donorId, body = {}) => w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId, bloodGroup: "O+", ...body } });
  // An address without a place on the map: no distance
  d.location = { latitude: 31.5204, longitude: 74.3587 };
  const none = await send("donor1");
  assert.equal(none.card.distance, null);
  // Editing the request to an address with a place gives it on both sides
  Object.assign(w.db.addresses[1], { coords: { latitude: 31.5497, longitude: 74.3436 } });
  assert.equal((await w.svc.editRequest({ seekerUserId: w.seeker, requestId: none.request.id, body: { addressId: "addr2" } })).ok, true);
  for (const u of [w.seeker, w.donorUser]) {
    const card = await seen(u, none.card.id);
    assert.deepEqual(card.distance, { km: 3.6, band: null });
    assert.doesNotMatch(JSON.stringify(card), /31\.5/, "coordinates stay on the server");
  }
  // A donor who hides the exact distance is shown as a band
  Object.assign(w.addDonor(2), { location: { latitude: 31.5204, longitude: 74.3587 }, showExactDistance: false });
  const hidden = await send("donor2", { addressId: "addr2" });
  assert.deepEqual(hidden.card.distance, { km: null, band: "2–5 km" });
  // Every method carries it
  const donors = [3, 4].map((n) => Object.assign(w.addDonor(n), { location: { latitude: 31.5204, longitude: 74.3587 } })._id);
  const s = await send(undefined, { method: "streak", units: 2, donorIds: donors, addressId: "addr2" });
  assert.equal(s.campaign.units[0].current.distance.km, 3.6);
});

test("an address keeps its place on the map only while its text stays the same", async () => {
  const Address = require("../models/addressModel");
  const ctl = require("../controllers/authController/addressController");
  const keep = [Address.findOneAndUpdate, Address.findOne];
  let set = null;
  Address.findOne = () => ({ select: () => ({ lean: async () => ({ province: "Punjab", city: "Okara", addressLine: "1 Road" }) }) });
  Address.findOneAndUpdate = async (_q, u) => ((set = u.$set), { _id: "a1" });
  const put = async (body) => {
    await ctl.updateAddress({ params: { id: "a1" }, user: { id: "u1" }, body }, { status: () => ({ json: () => {} }) });
    return set;
  };
  try {
    const at = { latitude: 31.5, longitude: 74.3 };
    assert.deepEqual(await put({ city: "Lahore", coords: at }), { province: "Punjab", city: "Lahore", coords: at });
    assert.deepEqual(await put({ city: "Multan" }), { province: "Punjab", city: "Multan", coords: { latitude: null, longitude: null } });
    assert.deepEqual(await put({ phone: "03001234567", user: "someone-else", isPrimary: true }), { phone: "03001234567" });
    assert.deepEqual((await put({ addressLine: "2 Road", coords: { latitude: 200, longitude: "a" } })).coords, { latitude: null, longitude: null });
  } finally {
    [Address.findOneAndUpdate, Address.findOne] = keep;
  }
});

test("Add Another Donor: beside a Pending and an Accepted donor, held once one is chosen; the card lists the unit's donors", async () => {
  const w = makeWorld();
  const [d2, d3, d4] = [w.addDonor(2), w.addDonor(3), w.addDonor(4)];
  const ok = async (p) => {
    const r = await p;
    assert.equal(r.ok, true, r.code);
    return r;
  };
  const first = (await ok(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+" } }))).card;
  const add = (donor) => w.svc.addDonor({ seekerUserId: w.seeker, requestId: first.requestId, body: { donorId: donor._id } });
  const names = async (id = first.id) => (await ok(w.svc.getCard({ userId: w.seeker, cardId: id }))).card.unitDonors.map((x) => [x.donorName, x.stage, x.holdReasons.length]);
  assert.equal(first.callUserId, null, "no call before the donor accepts");
  // The first donor is Pending
  const second = (await ok(add(d2))).card;
  assert.equal(second.unitId, first.unitId);
  assert.deepEqual(await names(), [["Bilal", "pending", 0], ["Donor 2", "pending", 0]]);
  // Asking the same donor twice is refused
  assert.equal((await add(d2)).code, "ALREADY_REQUESTED");
  // The first donor is Accepted: it stays Accepted and the new donor starts Pending
  await ok(w.svc.act({ userId: w.donorUser, cardId: first.id, action: "accept" }));
  await ok(add(d3));
  assert.deepEqual(await names(), [["Bilal", "accepted", 0], ["Donor 2", "pending", 0], ["Donor 3", "pending", 0]]);
  // In-app calls ring the other side once the chat is open
  assert.equal((await w.svc.getCard({ userId: w.seeker, cardId: first.id })).card.callUserId, w.donorUser);
  assert.equal((await w.svc.getCard({ userId: w.donorUser, cardId: first.id })).card.callUserId, w.seeker);
  // The donor chose the seeker: one candidate is arranged, the others wait On Hold
  await ok(w.svc.act({ userId: w.donorUser, cardId: first.id, action: "choose" }));
  await ok(add(d4));
  assert.deepEqual(await names(), [["Bilal", "seeker_selected", 0], ["Donor 2", "pending", 1], ["Donor 3", "pending", 1], ["Donor 4", "pending", 1]]);
  // The donor's own view never names the other candidates, and lists skip them
  assert.ok(!("unitDonors" in (await w.svc.getCard({ userId: w.donorUser, cardId: first.id })).card));
  assert.ok(!("unitDonors" in (await w.svc.listCards({ userId: w.seeker })).items[0]));
});
