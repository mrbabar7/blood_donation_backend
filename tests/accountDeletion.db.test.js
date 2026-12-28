// Deleting an account (services/accountDeletion.js) on a real MongoDB, through the real
// routes: the other person keeps the whole conversation, sees "Deleted account" and can't
// write or call; what was active ends; and nothing of the deleted person gives access again.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "accountdeletion" });

const NAME = "Deleted account";
const TEXT = "This user has deleted their account. You can still view your previous conversation, but you can no longer message or call this user.";
let seq = 0;
const cid = () => `client-${Date.now()}-${++seq}`;
const model = (name) => require(`../models/${name}`);
const forms = () => require("../models/formModel");
const oid = () => new (require("mongoose").Types.ObjectId)();

let svc = null;
let live = [];
function lifecycle() {
  if (!svc) {
    svc = require("../services/requestLifecycle/service").createRequestLifecycleService({
      repo: require("../services/requestLifecycle/repo").createMongoRepo(),
      inApp: require("../services/requestLifecycle/inApp"),
      push: { pushTo: async () => true, emitInApp: (userId, row) => live.push({ userId: String(userId), row }) },
    });
    require("../controllers/requestLifecycleController").__setService(svc);
    const sockets = require("../services/socketService");
    sockets.emitToUser = (userId, event, payload) => h.emits.push({ userId: String(userId), event, payload });
  }
  return svc;
}
async function person(name, over = {}) {
  lifecycle();
  const u = await h.makeUser({ name, profilePicture: `https://img.test/${name}.jpg`, ...over });
  await model("addressModel").create({ user: u._id, isPrimary: true, fullName: name, phone: "03001111111", province: "Punjab", city: "Lahore", addressLine: `${name} Street 7` });
  return u;
}
const asDonor = (user) =>
  forms().Donor.create({ userId: user._id, fullName: user.name, age: 30, gender: "male", bloodType: "O+", mobileNumber: "03112222222", province: "Punjab", district: "Lahore", isAvailable: true });
async function act(userId, cardId, action) {
  const r = await lifecycle().act({ userId: String(userId), cardId, action, body: {} });
  assert.ok(r.ok, `${action}: ${r.code}`);
}
async function pair(names) {
  const [seeker, donor] = [await person(names[0]), await person(names[1])];
  const donorDoc = await asDonor(donor);
  const r = await lifecycle().createSimpleRequest({ seekerUserId: String(seeker._id), body: { donorId: String(donorDoc._id), bloodGroup: "O+", validity: { hours: 72 }, notes: "Ask for me at gate 4" } });
  assert.ok(r.ok, r.code);
  await act(donor._id, r.card.id, "accept");
  return { seeker, donor, donorDoc, id: r.card.id, key: `r_${r.card.id}` };
}
const post = (who, key, body) => h.call(who, "POST", `/chats/${key}/messages`, { clientId: cid(), ...body });
async function say(who, key, text, extra = {}) {
  const r = await post(who, key, { text, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.message;
}
const conversation = async (who, key) => (await h.call(who, "GET", `/chats/${key}`)).body.conversation;
const history = async (who, key) => (await h.call(who, "GET", `/chats/${key}/messages`)).body.items;
const rows = async (who) => (await h.call(who, "GET", "/chats")).body.items;
const remove = (who) => h.call(who, "DELETE", "/donors/delete-account");
async function removed(who) {
  const r = await remove(who);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await h.M.User.exists({ _id: who._id }), null);
}
const got = (who, event) => h.emits.filter((e) => e.userId === String(who._id) && e.event === event);
/** Nothing in what the other person receives names the deleted one. */
const says = (value, ...words) => words.filter((w) => JSON.stringify(value).includes(w));

for (const leaver of ["seeker", "donor"]) {
  test(`the ${leaver} deletes the account: the other person keeps every message, sees no personal details and can't write`, async (t) => {
    if (h.skip(t)) return;
    const p = await pair([`Zarina${leaver}`, `Qasim${leaver}`]);
    const gone = p[leaver];
    const stays = p[leaver === "seeker" ? "donor" : "seeker"];
    const first = await say(gone, p.key, "I can meet you at ten.");
    await say(stays, p.key, "Good, thank you.", { replyTo: first.id });
    await say(gone, p.key, "Not read yet");
    await h.M.ChatMessage.updateOne({ _id: first.id }, { $set: { reactions: [{ userId: gone._id, emoji: "👍" }] } });
    const before = await h.M.ChatMessage.find({ requestId: p.id }).sort({ createdAt: 1 }).lean();
    h.emits.length = 0;
    live = [];

    await removed(gone);

    // The stored messages are exactly what they were
    assert.deepEqual(await h.M.ChatMessage.find({ requestId: p.id }).sort({ createdAt: 1 }).lean(), before);
    const items = await history(stays, p.key);
    assert.deepEqual(items.map((m) => [m.from, m.text]), [["them", "I can meet you at ten."], ["me", "Good, thank you."], ["them", "Not read yet"]]);
    assert.equal(items[0].senderName, NAME);
    assert.equal(items[0].reactions[0].name, NAME);
    assert.equal(items[1].replyTo.senderName, NAME);

    const c = await conversation(stays, p.key);
    assert.deepEqual({ name: c.other.name, photo: c.other.photo, userId: c.other.userId, deleted: c.other.deleted, presence: c.other.presence }, { name: NAME, photo: "", userId: null, deleted: true, presence: null });
    assert.deepEqual(c.access, { read: true, write: false, block: "ACCOUNT_DELETED", text: TEXT });
    assert.equal(c.call, null);
    assert.equal(c.canBlock, false);
    assert.equal(c.canShareLocation, false);
    const side = c.context.card[leaver];
    assert.deepEqual([side.name, side.deleted], [NAME, true]);
    assert.equal(c.context.card.final.status, "account_closed");
    const row = (await rows(stays)).find((x) => x.key === p.key);
    assert.deepEqual([row.other.name, row.other.deleted, row.other.photo, row.other.online, row.unread, row.last.text, row.access.block, row.call], [NAME, true, "", false, 2, "Not read yet", "ACCOUNT_DELETED", null]);
    assert.equal((await h.call(stays, "GET", `/chats?q=${gone.name}`)).body.items.length, 0, "not found by the old name");
    const list = await h.call(stays, "GET", "/chats");
    // `me` and the photos of the person who stays are their own
    assert.deepEqual(says([c, row, items, list.body], gone.name, `${gone.name} Street 7`, `${gone.name}.jpg`, "03001111111", "gate 4"), []);

    // Nothing can be sent, by any door
    const r = await post(stays, p.key, { text: "Are you there?" });
    assert.deepEqual([r.status, r.body.code], [403, "ACCOUNT_DELETED"]);
    assert.equal((await h.call(stays, "POST", `/chat/${p.id}/messages`, { text: "hello" })).status, 403);
    assert.equal(await h.M.ChatMessage.countDocuments({ requestId: p.id }), 3);
    // The person's own functions still work: read, report, delete for me, clear
    assert.equal((await h.call(stays, "POST", `/chats/${p.key}/read`, {})).status, 200);
    assert.equal((await rows(stays)).find((x) => x.key === p.key).unread, 0);
    assert.equal((await h.call(stays, "POST", `/chats/${p.key}/report`, { reason: "spam", messageId: first.id })).status, 201);
    assert.equal(await h.M.ChatFlag.countDocuments({ messageId: first.id, reporterId: stays._id }), 1);

    // The open chat is told to load again, and the notice doesn't name the person
    assert.ok(got(stays, "chat:context").some((e) => e.payload.key === p.key));
    const notice = live.find((x) => x.userId === String(stays._id) && x.row.data.event === "account_closed");
    assert.ok(notice);
    assert.deepEqual(says([notice.row, await h.M.Notification.find({ userId: stays._id }).lean()], gone.name), []);
    // The deleted person has no way in
    assert.equal((await h.call(gone, "GET", `/chats/${p.key}`)).status, 401);

    // App versions before the shared chat: the conversation stays in the list and opens, read-only
    const old = (await h.call(stays, "GET", "/chat/conversations")).body.conversations.find((x) => String(x.requestId) === p.id);
    assert.deepEqual([old.otherName, old.otherProfilePicture, old.readOnly, old.lastMessage], [NAME, "", true, "Not read yet"]);
    const opened = await h.call(stays, "GET", `/chat/${p.id}/messages`);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.deepEqual([opened.body.otherName, opened.body.readOnly, opened.body.messages.length], [NAME, true, 3]);
  });
}

test("the request record stays with its steps; the seeker's name, phone, address and notes are gone from it", async (t) => {
  if (h.skip(t)) return;
  const p = await pair(["Rubina", "Danish"]);
  const { DonationRequest } = forms();
  const RequestEvent = model("requestEventModel");
  const steps = await RequestEvent.countDocuments({ requestId: p.id });
  await removed(p.seeker);
  const card = await DonationRequest.findById(p.id).lean();
  assert.deepEqual([card.lc.final.status, card.requestedBloodType, String(card.seekerId)], ["account_closed", "O+", String(p.seeker._id)]);
  assert.deepEqual([card.seekerName, card.seekerPhone, card.seekerLocation.addressLine, card.seekerLocation.city], [NAME, "", "", "Lahore"]);
  const parent = await model("bloodRequestModel").findById(card.lc.parentRequestId).lean();
  assert.deepEqual([parent.seekerName, parent.seekerPhone, parent.notes, parent.location.addressLine], [NAME, "", "", ""]);
  assert.equal(await RequestEvent.countDocuments({ requestId: p.id }), steps + 1, "the history only grew");
  const seen = await lifecycle().getCard({ userId: String(p.donor._id), cardId: p.id });
  assert.ok(seen.ok, seen.code);
  assert.deepEqual([seen.card.seeker.name, seen.card.seeker.deleted, seen.card.callUserId, seen.card.location.addressLine], [NAME, true, null, ""]);
  for (const [m, q] of [["addressModel", { user: p.seeker._id }], ["notificationModel", { userId: p.seeker._id }], ["chatStateModel", { userId: p.seeker._id }]]) assert.equal(await model(m).countDocuments(q), 0, m);
});

test("a Streak request ends with the account: no reminder is written for the deleted person", async (t) => {
  if (h.skip(t)) return;
  const [seeker, donor] = [await person("StreakSeeker"), await person("StreakDonor")];
  const donorDoc = await asDonor(donor);
  const r = await lifecycle().createSimpleRequest({
    seekerUserId: String(seeker._id),
    body: { method: "streak", bloodGroup: "O+", units: 2, donorIds: [String(donorDoc._id)] },
  });
  assert.ok(r.ok, JSON.stringify(r));
  const request = await model("bloodRequestModel").findOne({ seekerId: seeker._id }).lean();
  assert.equal(request.campaign.status, "active");
  live = [];
  await removed(seeker);

  const after = await model("bloodRequestModel").findById(request._id).lean();
  assert.equal(after.campaign.status, "not_fulfilled");
  assert.equal(after.campaign.endedBy, "account_closed");
  assert.equal(after.campaign.nextAt, null, "the worker has nothing left to do");
  const card = await forms().DonationRequest.findOne({ seekerId: seeker._id }).lean();
  assert.equal(card.lc.final.status, "account_closed");
  assert.deepEqual(live.filter((n) => n.userId === String(seeker._id)), []);
  assert.equal(await model("notificationModel").countDocuments({ userId: seeker._id }), 0);
  assert.ok(live.some((n) => n.userId === String(donor._id)), "the donor is told");
});

test("a committed person can't delete the account, and nothing has changed", async (t) => {
  if (h.skip(t)) return;
  const p = await pair(["Nadia", "Imran"]);
  await act(p.donor._id, p.id, "choose");
  for (const who of [p.seeker, p.donor]) {
    const r = await remove(who);
    assert.deepEqual([r.status, r.body.code, r.body.cardId], [409, "ACCOUNT_COMMITTED", p.id]);
  }
  assert.equal((await conversation(p.donor, p.key)).other.name, "Nadia");
  assert.equal((await conversation(p.donor, p.key)).access.write, true);
});

test("calls end for the other person, no new call can start, and call history says Deleted account", async (t) => {
  if (h.skip(t)) return;
  const p = await pair(["Farah", "Tariq"]);
  const q = await pair(["Hassan", "Noman"]);
  const Call = model("callModel");
  const auth = require("../services/callAuthService");
  const at = new Date(Date.now() - 60000);
  const running = await Call.create({ requestId: p.id, callerId: p.donor._id, calleeId: p.seeker._id, status: "accepted", startedAt: at, answeredAt: at, connectedAt: at, liveUsers: [p.donor._id, p.seeker._id] });
  const ringing = await Call.create({ requestId: q.id, callerId: q.seeker._id, calleeId: q.donor._id, status: "ringing", startedAt: new Date(), expiresAt: new Date(Date.now() + 40000) });
  const share = await h.M.ChatMessage.create({ requestId: p.id, senderId: p.seeker._id, receiverId: p.donor._id, location: { latitude: 31, longitude: 74, isLive: true, expiresAt: new Date(Date.now() + 3600000) } });
  const signal = { requestId: p.id, userA: String(p.seeker._id), userB: String(p.donor._id) };
  assert.equal(await auth.isCallPair(signal), true);
  assert.equal((await auth.canInvite({ requestId: p.id, callerId: String(p.donor._id), calleeId: String(p.seeker._id) })).ok, true);
  h.emits.length = 0;

  await removed(p.seeker);
  await removed(q.seeker);

  const [a, b] = [await Call.findById(running._id).lean(), await Call.findById(ringing._id).lean()];
  assert.equal(a.status, "completed");
  assert.ok(a.durationSeconds >= 59);
  assert.equal(b.status, "missed");
  assert.deepEqual(got(p.donor, "call:state").map((e) => [e.payload.call.callId, e.payload.call.status]), [[String(running._id), "completed"]]);
  assert.deepEqual(got(q.donor, "call:state").map((e) => e.payload.call.status), ["missed"]);
  assert.equal((await h.M.ChatMessage.findById(share._id).lean()).location, undefined, "the shared place is gone");
  assert.equal((await auth.canInvite({ requestId: p.id, callerId: String(p.donor._id), calleeId: String(p.seeker._id) })).ok, false);
  const log = (await h.call(p.donor, "GET", "/calls/history")).body.calls;
  assert.deepEqual(log.map((c) => [c.otherName, c.otherDeleted, c.otherProfilePicture, c.outcome]), [[NAME, true, "", "answered"]]);
  // Even a request that is somehow still open refuses a call to someone without an account
  const r = await pair(["Kiran", "Waleed"]);
  await h.M.User.deleteOne({ _id: r.seeker._id });
  assert.deepEqual(await auth.canInvite({ requestId: r.id, callerId: String(r.donor._id), calleeId: String(r.seeker._id) }), { ok: false, reason: "account_deleted" });
});

test("sessions, refresh tokens and a new account with the same details give no access to the old conversations", async (t) => {
  if (h.skip(t)) return;
  const sessions = require("../utils/sessionService");
  const p = await pair(["Sidra", "Junaid"]);
  await say(p.seeker, p.key, "Hello");
  const s = await sessions.startSession(p.seeker, { headers: {}, body: {} });
  assert.equal((await sessions.authenticateAccessToken(s.token)).ok, true);
  const { email, phone } = p.seeker;
  await removed(p.seeker);
  assert.deepEqual([(await sessions.authenticateAccessToken(s.token)).code, (await sessions.rotateRefreshToken(s.refreshToken, { headers: {}, body: {} })).ok], ["SESSION_REVOKED", false]);
  const again = await h.makeUser({ name: "Sidra", email, phone });
  assert.equal((await h.call(again, "GET", `/chats/${p.key}`)).status, 404);
  assert.equal((await rows(again)).length, 0);
  assert.equal((await conversation(p.donor, p.key)).other.name, NAME, "the old conversation isn't linked to the new account");
});

test("only the donor profile is deleted: the person still has an account and isn't called deleted", async (t) => {
  if (h.skip(t)) return;
  const p = await pair(["Mehwish", "Adnan"]);
  await say(p.donor, p.key, "I'm leaving the donor list.");
  const res = { status() { return this; }, json(b) { this.body = b; return this; } };
  await require("../controllers/donorController/deleteProfile").deleteProfile({ user: { id: String(p.donor._id) }, headers: {} }, res);
  assert.equal(res.body.success, true);
  let c = await conversation(p.seeker, p.key);
  assert.equal(c.other.deleted, undefined);
  assert.equal(c.access.block, "ENDED");
  assert.equal((await h.call(p.seeker, "GET", `/chat/${p.id}/messages`)).status, 200, "an older app can open it too");
  // Later the whole account goes: found through the messages
  await removed(p.donor);
  c = await conversation(p.seeker, p.key);
  assert.deepEqual([c.other.name, c.other.deleted, c.access.block], [NAME, true, "ACCOUNT_DELETED"]);
});

test("accounts deleted before this change read the same way, and a chat the person had deleted stays hidden", async (t) => {
  if (h.skip(t)) return;
  const p = await pair(["Oldseeker", "Olddonor"]);
  await say(p.donor, p.key, "From before");
  await model("chatDeletionModel").create({ userId: p.seeker._id, otherUserId: p.donor._id, deletedAt: new Date() });
  const q = await pair(["Oldtwo", "Oldthree"]);
  await say(q.seeker, q.key, "Still here");
  for (const [who, card, final] of [[p.donor, p.id, "account_closed"], [q.seeker, q.id, "account_closed"]]) {
    // What the earlier deletion left behind: the name on the card, no account, no profile
    await forms().DonationRequest.updateOne({ _id: card }, { $set: { "lc.final": { status: final, at: new Date(), byKind: "system" }, "lc.stage": null } });
    await forms().Donor.deleteOne({ userId: who._id });
    await h.M.User.deleteOne({ _id: who._id });
  }
  assert.equal((await rows(p.seeker)).some((r) => r.key === p.key), false);
  assert.equal((await history(p.seeker, p.key)).length, 0);
  const c = await conversation(q.donor, q.key);
  assert.deepEqual([c.other.name, c.context.card.seeker.name, c.access.block], [NAME, NAME, "ACCOUNT_DELETED"]);
  assert.deepEqual((await history(q.donor, q.key)).map((m) => m.text), ["Still here"]);
});

async function join(by, orgId, role) {
  const who = await h.makeUser({ name: `${role} person` });
  const r = await h.call(by, "POST", `/organizations/workspace/${orgId}/team/invitations`, { contact: who.email, role, branchIds: [] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await h.call(who, "POST", `/organizations/invitations/${r.body.invitation.id}/accept`, {})).status, 200);
  return who;
}
const open = async (who, kind, refId, as) => (await h.call(who, "POST", "/conversations/open", { kind, refId: String(refId), ...(as ? { as } : {}) })).body.conversation;
const send = (who, id, text, as = "") => h.call(who, "POST", `/conversations/${id}/messages${as ? `?as=${as}` : ""}`, { clientId: cid(), type: "text", text });

test("blood bank: the request ends and is erased, staff keep the conversation read-only; a staff member who leaves takes no conversation along", async (t) => {
  if (h.skip(t)) return;
  const s = await h.approvedOrg(await h.makeAdmin());
  const front = await join(s.user, s.orgId, "front_desk");
  const seeker = await person("Lubna");
  const other = await person("Saima");
  const req = await h.bloodRequest(s, seeker, { contactName: "Lubna", contactPhone: "03001111111" });
  const req2 = await h.bloodRequest(s, other);
  const c = await open(seeker, "bloodbank_request", req._id);
  const c2 = await open(other, "bloodbank_request", req2._id);
  assert.equal((await send(seeker, c.id, "Is it ready? Ring 0300 1111111")).status, 201);
  assert.equal((await send(front, c.id, "In an hour.", "org")).status, 201);
  const place = await h.M.ConvMessage.create({ conversationId: c.id, clientId: cid(), side: "user", senderId: seeker._id, senderName: "Lubna", type: "location", location: { latitude: 31, longitude: 74 } });
  assert.equal((await send(front, c2.id, "Please bring the form.", "org")).status, 201);
  h.emits.length = 0;

  await removed(seeker);
  const stored = await h.M.BloodRequest.findById(req._id).lean();
  assert.deepEqual([stored.status, stored.open, stored.contactName, stored.contactPhone], ["cancelled", false, "", ""]);
  const key = `o_${c.id}`;
  const v = await conversation(front, key);
  assert.deepEqual([v.other.name, v.other.deleted, v.access.write, v.access.block, v.access.text], [NAME, true, false, "ACCOUNT_DELETED", TEXT]);
  const items = await history(front, key);
  assert.equal((await h.M.ConvMessage.findById(place._id).lean()).location, undefined);
  assert.deepEqual(items.filter((m) => m.type !== "deleted").map((m) => [m.senderName, m.text]), [[NAME, "Is it ready? Ring •••"], ["front_desk person", "In an hour."]]);
  const inbox = (await h.call(front, "GET", `/conversations/organization/${s.orgId}`)).body.items;
  assert.equal(inbox.find((x) => x.id === c.id).requesterName, NAME);
  const r = await send(front, c.id, "Hello?", "org");
  assert.deepEqual([r.status, r.body.code], [403, "ACCOUNT_DELETED"]);
  assert.ok(got(front, "chat:context").some((e) => e.payload.key === key));

  // The staff member deletes their account: the person still talks to the bank
  await removed(front);
  const mine = await conversation(other, `s_${c2.id}`);
  assert.equal(mine.access.write, true);
  assert.deepEqual((await history(other, `s_${c2.id}`)).map((m) => [m.senderName, m.text]), [[NAME, "Please bring the form."]]);
  assert.equal((await post(other, `s_${c2.id}`, { text: "Who is there now?" })).status, 201);
});

test("ambulance and hospital: open requests end and free what they held; refused with a patient on board or while driving", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await h.approvedOrg(admin, { type: "ambulance", organization: { legalName: "Rapid Trust", tradingName: "Rapid" } });
  const driver = await join(s.user, s.orgId, "driver");
  const trip = (user, over) =>
    h.M.Trip.create({
      requesterId: user._id, requesterName: user.name, contactPhone: "03001234567", patientName: user.name, condition: "cardiac", pickup: { address: "Mall Road" },
      organizationId: s.org._id, branchId: s.branch._id, listingId: s.listing._id, serviceName: "Rapid", driverUserId: driver._id, driverName: "D", history: [], ...over,
    });
  const [a, b] = [await person("Uzma"), await person("Yasir")];
  const [t1, t2] = [await trip(a, { status: "en_route", track: { lat: 31, lng: 74, at: new Date() } }), await trip(b, { status: "transporting" })];
  await h.M.Membership.updateOne({ userId: driver._id }, { $set: { "driver.currentTripId": t1._id } });

  let r = await remove(b);
  assert.deepEqual([r.status, r.body.code, r.body.cardId], [409, "ACCOUNT_COMMITTED", null]);
  assert.match(r.body.message, /patient is in the ambulance/);
  r = await remove(driver);
  assert.equal(r.status, 409);
  assert.match(r.body.message, /driver of an ambulance trip/);

  h.notes.length = 0;
  await removed(a);
  const ended = await h.M.Trip.findById(t1._id).lean();
  assert.deepEqual([ended.status, ended.open, ended.cancelledBy, ended.cancelReason, ended.track.lat], ["cancelled", false, "system", "account_deleted", null]);
  assert.deepEqual([ended.requesterName, ended.contactPhone, ended.patientName, ended.condition], [NAME, "", NAME, "cardiac"]);
  assert.equal((await h.M.Membership.findOne({ userId: driver._id }).lean()).driver.currentTripId, null);
  assert.ok(h.notes.some((n) => String(n.userId) === String(driver._id) && n.title === "Trip cancelled"));
  assert.ok(h.notes.some((n) => String(n.userId) === String(s.user._id) && n.title === "Ambulance request cancelled"));

  const hosp = await h.approvedOrg(admin, { type: "hospital", organization: { legalName: "City Trust", tradingName: "City", legalForm: "trust" } });
  const c = await person("Zoya");
  const care = (over) =>
    h.M.CareRequest.create({
      requesterId: c._id, requesterName: "Zoya", contactPhone: "03001234567", patient: { name: "Zoya", age: 30, sex: "female", relation: "self" }, organizationId: hosp.org._id, branchId: hosp.branch._id,
      listingId: hosp.listing._id, hospitalName: "City", departmentId: oid(), departmentName: "Radiology", serviceId: oid(), serviceKey: "mri", serviceName: "MRI", mode: "appointment", expiresAt: new Date(Date.now() + 3600000), ...over,
    });
  const [c1, c2] = [await care({}), await care({ status: "completed", open: false, patient: { name: "Her Son", relation: "family" } })];
  await removed(c);
  const [e1, e2] = [await h.M.CareRequest.findById(c1._id).lean(), await h.M.CareRequest.findById(c2._id).lean()];
  assert.deepEqual([e1.status, e1.cancelledBy, e1.patient.name, e1.contactPhone, e1.serviceName], ["cancelled", "system", NAME, "", "MRI"]);
  assert.deepEqual([e2.status, e2.requesterName, e2.patient.name], ["completed", NAME, "Her Son"]);
});

test("every way to delete does the same, a retry is safe, and the admin chat monitor keeps both sides", async (t) => {
  if (h.skip(t)) return;
  const password = await require("bcryptjs").hash("Secret#123", 4);
  const [p, q] = [await pair(["Amber", "Shahid"]), await pair(["Beena", "Rizwan"])];
  for (const x of [p, q]) await say(x.seeker, x.key, "One message");
  await h.M.User.updateOne({ _id: p.seeker._id }, { $set: { password } });
  assert.equal((await h.call(p.seeker, "DELETE", "/user/delete-account", { password: "wrong" })).status, 400);
  assert.equal((await h.call(p.seeker, "DELETE", "/user/delete-account", { password: "Secret#123" })).status, 200);

  const { fulfillDataRequest } = require("../controllers/admin/privacyController");
  const session = await require("../utils/sessionService").startSession(q.seeker, { headers: {}, body: {} });
  const admin = await h.makeAdmin("platform_admin");
  const request = await model("dataRequestModel").create({ userId: q.seeker._id, requesterName: "Beena", type: "deletion" });
  const run = async () => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await fulfillDataRequest({ params: { id: String(request._id) }, admin, headers: {} }, res);
    return res.code;
  };
  assert.equal(await run(), 200);
  assert.equal((await require("../utils/sessionService").authenticateAccessToken(session.token)).ok, false, "signed out at once");
  assert.equal(await run(), 200, "already deleted");
  for (const x of [p, q]) {
    assert.equal((await conversation(x.donor, x.key)).other.name, NAME);
    assert.equal((await history(x.donor, x.key)).length, 1);
  }
  const seen = (await h.call(admin, "GET", "/admin/chats?limit=50")).body.conversations.find((x) => String(x.requestId) === p.id);
  assert.deepEqual(seen.participants.map((u) => u.name).sort(), [NAME, "Shahid"].sort());
});

async function photo() {
  const saved = await h.store.save({ buffer: h.PNG }, { ext: "png" });
  return { image: { url: "/chat/x/image/y", key: require("crypto").randomBytes(16).toString("hex"), storage: saved, mimeType: "image/png" } };
}
const stored = (m) => h.store.files.has(m.image.storage.publicId);

test("in the deleted person's own messages the phone numbers, email and places go; the rest, and photos, stay", async (t) => {
  if (h.skip(t)) return;
  const p = await pair(["Parveen", "Khalid"]);
  await h.M.User.updateOne({ _id: p.seeker._id }, { $set: { phone: "+923214567890" } });
  const { ChatMessage, ChatFlag } = h.M;
  const text = async (who, body) => (await ChatMessage.create({ requestId: p.id, senderId: who._id, receiverId: who === p.seeker ? p.donor._id : p.seeker._id, ...body }))._id;
  const ids = {
    number: await text(p.seeker, { text: "Call 0321-4567890 or +92 321 456 7890, bed 12", edits: [{ text: "Call 03214567890", at: new Date() }] }),
    urdu: await text(p.seeker, { text: "نمبر ۰۳۲۱۴۵۶۷۸۹۰ ہے" }),
    address: await text(p.seeker, { text: `Write to ${p.seeker.email.toUpperCase()} or 03001111111` }),
    other: await text(p.seeker, { text: "The hospital is 04235761999, file 103214567890" }),
    theirs: await text(p.donor, { text: "So I call 03214567890?" }),
    place: await text(p.seeker, { location: { latitude: 31.5, longitude: 74.3, label: "Home" } }),
    photo: await text(p.seeker, await photo()),
    withdrawn: await text(p.seeker, { ...(await photo()), text: "Oops", deletedForEveryone: true, deletedAt: new Date() }),
    reported: await text(p.seeker, { text: "Pay me first", deletedForEveryone: true, deletedAt: new Date() }),
  };
  await ChatFlag.create({ messageId: ids.reported, requestId: p.id, senderId: p.seeker._id, receiverId: p.donor._id, text: "Pay me first", reasons: ["reported_scam"], severity: "high", source: "user_report", reporterId: p.donor._id });
  const before = { photo: await ChatMessage.findById(ids.photo).lean(), withdrawn: await ChatMessage.findById(ids.withdrawn).lean() };

  await removed(await h.M.User.findById(p.seeker._id));
  const now = async (k) => ChatMessage.findById(ids[k]).lean();
  assert.equal((await now("number")).text, "Call ••• or •••, bed 12");
  assert.equal((await now("number")).edits[0].text, "Call •••");
  assert.equal((await now("urdu")).text, "نمبر ••• ہے");
  assert.equal((await now("address")).text, "Write to ••• or •••", "the number of a saved address too");
  assert.equal((await now("other")).text, "The hospital is 04235761999, file 103214567890", "other numbers stay");
  assert.equal((await now("theirs")).text, "So I call 03214567890?", "the other person's messages are theirs");
  assert.deepEqual([(await now("place")).location, (await now("place")).deletedForEveryone], [undefined, true]);
  assert.deepEqual([(await now("withdrawn")).text, (await now("withdrawn")).image, stored(before.withdrawn)], ["", undefined, false]);
  assert.equal((await now("reported")).text, "Pay me first", "evidence of a report stays");

  // What the other person sees: every message in place, in order, with its photo
  const items = await history(p.donor, p.key);
  assert.equal(items.length, 9);
  assert.deepEqual(items.map((m) => m.id), Object.values(ids).map(String));
  assert.equal(items.find((m) => m.id === String(ids.place)).type, "deleted");
  assert.equal((await fetch(`${h.base}/chat/${p.id}/image/${before.photo.image.key}`, { headers: { "x-test-user": String(p.donor._id) } })).status, 200);
  assert.deepEqual(says(items.filter((m) => m.from === "them" && m.id !== String(ids.other)), "3214567890", "456 7890", "@example.test", "31.5"), []);
});

test("messages are never deleted, not even when both accounts are gone", async (t) => {
  if (h.skip(t)) return;
  const p = await pair(["Saba", "Usman"]);
  await say(p.seeker, p.key, "One");
  await say(p.donor, p.key, "Two");
  const count = () => h.M.ChatMessage.countDocuments({ requestId: p.id });
  await removed(p.seeker);
  assert.equal(await count(), 2);
  await removed(p.donor);
  assert.equal(await count(), 2);
});

test("access: other devices are out before the cleanup, push tokens are gone, a ringing phone stops, and later notifications go nowhere", async (t) => {
  if (h.skip(t)) return;
  const sessions = require("../utils/sessionService");
  const sockets = require("../services/socketService");
  const push = require("../services/callPushService");
  const care = require("../services/organizations/careRequests");
  const p = await pair(["Tahira", "Bilal"]);
  await h.M.User.updateOne({ _id: p.donor._id }, { $set: { fcmToken: "fcm-1", pushToken: "fcm-1", expoPushToken: "expo-1" } });
  const user = await h.M.User.findById(p.donor._id);
  const [mine, other] = [await sessions.startSession(user, { headers: {} }), await sessions.startSession(user, { headers: {} })];
  const sid = require("jsonwebtoken").decode(mine.token).sid;
  await model("sessionModel").updateOne({ _id: require("jsonwebtoken").decode(other.token).sid }, { $set: { callFcmToken: "other-phone" } });
  await model("callModel").create({ requestId: p.id, callerId: p.seeker._id, calleeId: p.donor._id, status: "ringing", startedAt: new Date(), expiresAt: new Date(Date.now() + 40000) });

  const real = { disconnectUser: sockets.disconnectUser, close: care.closeForRequester };
  const [cut, cancelled] = [[], []];
  let during = null;
  sockets.disconnectUser = async (id, o) => { cut.push([String(id), o.reason, o.exceptSessionId || null]); };
  push.setSender(async (m) => { if (m.data.type === "CALL_CANCELLED") cancelled.push(m.token); });
  // The first step of the cleanup
  care.closeForRequester = async (...a) => {
    const u = await h.M.User.findById(user._id).lean();
    during = { mine: (await sessions.authenticateAccessToken(mine.token)).ok, other: (await sessions.authenticateAccessToken(other.token)).code, refresh: (await sessions.rotateRefreshToken(other.refreshToken, { headers: {} })).ok, tokens: [u.fcmToken, u.pushToken, u.expoPushToken] };
    return real.close(...a);
  };
  try {
    assert.deepEqual(await require("../services/accountDeletion").deleteAccount(user, { sessionId: sid }), { ok: true });
  } finally {
    Object.assign(sockets, { disconnectUser: real.disconnectUser });
    care.closeForRequester = real.close;
  }
  assert.deepEqual(during, { mine: true, other: "SESSION_REVOKED", refresh: false, tokens: [null, null, null] });
  const id = String(user._id);
  assert.deepEqual(cut, [[id, "account_closed", sid], [id, "account_deleted", null]], "live connections too");
  assert.deepEqual(cancelled, ["other-phone"], "the phone that was signed out a moment ago stops ringing");
  for (const s of [mine, other]) {
    assert.equal((await sessions.authenticateAccessToken(s.token)).code, "SESSION_REVOKED");
    assert.equal((await sessions.rotateRefreshToken(s.refreshToken, { headers: {} })).ok, false);
  }
  assert.equal(await model("sessionModel").countDocuments({ userId: id }), 0);
  assert.equal(await require("../controllers/notificationController").createNotification({ userId: id, title: "Hello", message: "Late" }), null);
  assert.equal(await h.M.Notification.countDocuments({ userId: id }), 0);
});

test("a refused deletion signs nobody out", async (t) => {
  if (h.skip(t)) return;
  const sessions = require("../utils/sessionService");
  const p = await pair(["Naila", "Zubair"]);
  await act(p.donor._id, p.id, "choose");
  await h.M.User.updateOne({ _id: p.donor._id }, { $set: { fcmToken: "keep" } });
  const s = await sessions.startSession(p.donor, { headers: {} });
  assert.equal((await remove(p.donor)).status, 409);
  assert.equal((await sessions.authenticateAccessToken(s.token)).ok, true);
  assert.equal((await h.M.User.findById(p.donor._id)).fcmToken, "keep");
});

test("past ambulance trips and hospital requests keep the service's record, not the way to the person", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await h.approvedOrg(admin, { type: "ambulance", organization: { legalName: "Swift Trust", tradingName: "Swift" } });
  const c = await person("Rehana");
  const trip = (over) =>
    h.M.Trip.create({
      requesterId: c._id, requesterName: "Rehana", contactPhone: "03001234567", condition: "cardiac", note: "Second floor", pickup: { address: "House 9, Mall Road", lat: 31.5, lng: 74.3 }, destination: { address: "City Hospital", lat: 31.6, lng: 74.4 },
      organizationId: s.org._id, branchId: s.branch._id, listingId: s.listing._id, serviceName: "Swift", open: false, vehicle: { plate: "LEA 1", kind: "" }, staffNote: "Took the ring road",
      history: [{ status: "requested", at: new Date(), by: "requester", note: "by the gate" }, { status: "completed", at: new Date(), by: "driver", byName: "Aslam", note: "Handed over" }], ...over,
    });
  const given = await trip({ status: "completed", patientName: "Her Father" });
  const missed = await trip({ status: "expired", patientName: "Her Father" });
  await h.M.Notification.create({ userId: s.user._id, message: "LEA 1 is going to House 9, Mall Road.", data: { tripId: String(given._id) } });
  await removed(c);
  const [a, b] = [await h.M.Trip.findById(given._id).lean(), await h.M.Trip.findById(missed._id).lean()];
  for (const x of [a, b]) {
    assert.deepEqual([x.requesterName, x.contactPhone, x.note, x.pickup, x.destination], [NAME, "", "", { address: "", lat: null, lng: null }, { address: "", lat: null, lng: null }]);
    assert.deepEqual([x.condition, x.vehicle.plate, x.staffNote, x.history.map((e) => e.note)], ["cardiac", "LEA 1", "Took the ring road", ["", "Handed over"]]);
  }
  assert.deepEqual([a.patientName, b.patientName], ["Her Father", NAME], "the name of a patient who was carried stays with the service");
  assert.equal((await h.M.Notification.findOne({ userId: s.user._id, "data.tripId": String(given._id) }).lean()).message, "LEA 1 is going to the pickup point.");
});

test("support team: chats and names go, a problem report about a request stays without the name", async (t) => {
  if (h.skip(t)) return;
  const { SupportMessage, SupportConversation } = model("supportMessageModel");
  const [SupportCall, DataRequest, Review, EmailLog] = ["supportCallModel", "dataRequestModel", "reviewModel", "emailLogModel"].map(model);
  const [a, b] = [await person("Ghazala"), await person("Faisal")];
  for (const u of [a, b]) {
    await SupportConversation.create({ userId: u._id, status: "open", unreadByAdmin: 1, lastMessagePreview: `I'm on ${u.phone}` });
    await SupportMessage.create({ userId: u._id, senderType: "user", senderName: u.name, text: `I'm on ${u.phone}`, ...(u === b ? { kind: "problem_report", cardId: oid() } : {}) });
    await SupportCall.create({ userId: u._id, userName: u.name, status: "missed", expiresAt: new Date(), notes: `${u.name} is upset` });
    await DataRequest.create({ userId: u._id, requesterName: u.name, type: "deletion" });
    await Review.create({ userId: u._id, name: u.name, city: "Lahore", rating: 5, comment: `Great. ${u.phone}` });
    await EmailLog.create({ to: u.email, status: "sent" });
    await removed(u);
  }
  assert.equal(await SupportMessage.countDocuments({ userId: a._id }) + (await SupportConversation.countDocuments({ userId: a._id })), 0);
  const kept = await SupportMessage.findOne({ userId: b._id }).lean();
  assert.deepEqual([kept.senderName, kept.text], [NAME, "I'm on •••"]);
  const thread = await SupportConversation.findOne({ userId: b._id }).lean();
  assert.deepEqual([thread.status, thread.unreadByAdmin, thread.lastMessagePreview], ["resolved", 0, "I'm on •••"]);
  for (const u of [a, b]) {
    const [call, asked, review] = [await SupportCall.findOne({ userId: u._id }).lean(), await DataRequest.findOne({ userId: u._id }).lean(), await Review.findOne({ userId: u._id }).lean()];
    assert.deepEqual([call.userName, call.notes, call.status, call.disposition], [NAME, "", "missed", "other"]);
    assert.deepEqual([asked.requesterName, asked.status], [NAME, "completed"]);
    assert.deepEqual([review.name, review.city, review.comment, review.rating], [NAME, "", "Great. •••", 5]);
    assert.equal(await EmailLog.countDocuments({ to: u.email }), 0);
  }
});

test("a registration that was never approved loses its documents and the identity in it; an approved one stays", async (t) => {
  if (h.skip(t)) return;
  const applicant = await person("Shazia");
  const app = await h.submittedApp({}, applicant);
  const id = app.id || app._id || (await h.M.Application.findOne({ applicantId: applicant._id }))._id;
  const docs = await h.M.Document.find({ applicationId: id }).lean();
  assert.ok(docs.length > 0 && docs.every((d) => h.store.files.has(d.storage.publicId)));
  const approved = await h.approvedOrg(await h.makeAdmin());
  await removed(applicant);
  await removed(approved.user);
  const after = await h.M.Application.findById(id).lean();
  assert.deepEqual([after.status, after.representative.fullName, after.representative.cnic, after.branch.phone], ["withdrawn", NAME, "", ""]);
  assert.ok(docs.every((d) => !h.store.files.has(d.storage.publicId)));
  assert.equal(await h.M.Document.countDocuments({ applicationId: id, status: { $ne: "erased" } }), 0);
  const org = await h.M.Application.findOne({ organizationId: approved.org._id }).lean();
  assert.equal(org.status, "approved");
  assert.notEqual(org.representative.fullName, NAME);
});

test("accounts deleted earlier can be cleaned with only their id, twice, without touching anyone else", async (t) => {
  if (h.skip(t)) return;
  const erasure = require("../services/accountErasure");
  const p = await pair(["Earlier", "Stays"]);
  await say(p.seeker, p.key, "Still readable");
  await forms().Donor.deleteOne({ userId: p.seeker._id });
  await h.M.User.deleteOne({ _id: p.seeker._id });
  const ids = await erasure.forgottenPeople();
  assert.ok(ids.includes(String(p.seeker._id)));
  assert.equal(ids.includes(String(p.donor._id)), false);
  for (let i = 0; i < 2; i += 1) {
    await erasure.eraseShared({ _id: p.seeker._id }, new Date());
    await erasure.removeOwn({ _id: p.seeker._id });
  }
  const card = await forms().DonationRequest.findById(p.id).lean();
  assert.deepEqual([card.seekerName, card.seekerPhone, card.seekerLocation.addressLine], [NAME, "", ""]);
  assert.equal(await model("addressModel").countDocuments({ user: p.seeker._id }), 0);
  assert.equal(await model("addressModel").countDocuments({ user: p.donor._id }), 1);
  assert.deepEqual((await history(p.donor, p.key)).map((m) => m.text), ["Still readable"]);
});
