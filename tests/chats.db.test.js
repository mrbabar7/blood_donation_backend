// The shared chat (/chats) on a real MongoDB, with real blood requests made by the
// Request Lifecycle service. Donors and seekers in both directions, several requests
// between the same people, status changes, message functions, blocking, clearing,
// notifications, access and the chat list; and the same functions for requests to blood banks.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "chats" });

const MIN = 60 * 1000;
let seq = 0;
const cid = () => `client-${Date.now()}-${++seq}`;
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));
let svc = null;

function lifecycle() {
  if (!svc) {
    svc = require("../services/requestLifecycle/service").createRequestLifecycleService({
      repo: require("../services/requestLifecycle/repo").createMongoRepo(),
      inApp: require("../services/requestLifecycle/inApp"),
      push: { pushTo: async () => true, emitInApp: () => {} },
    });
  }
  return svc;
}
async function person(name, over = {}) {
  const u = await h.makeUser({ name, ...over });
  await require("../models/addressModel").create({ user: u._id, isPrimary: true, fullName: name, phone: "03001111111", province: "Punjab", city: "Lahore", addressLine: "1 Road" });
  return u;
}
async function asDonor(user) {
  const { Donor } = require("../models/formModel");
  const d = await Donor.create({ userId: user._id, fullName: `${user.name} Donor`, age: 30, gender: "male", bloodType: "O+", mobileNumber: "03112222222", province: "Punjab", district: "Lahore", isAvailable: true });
  return d;
}
async function request(seeker, donorDoc, { accept = true } = {}) {
  const r = await lifecycle().createSimpleRequest({ seekerUserId: String(seeker._id), body: { donorId: String(donorDoc._id), bloodGroup: "O+", validity: { hours: 72 } } });
  assert.ok(r.ok, `${r.code} ${r.reason || ""}`);
  if (accept) await act(donorDoc.userId, r.card.id, "accept");
  return { id: r.card.id, key: `r_${r.card.id}` };
}
async function act(userId, cardId, action, body = {}) {
  const r = await lifecycle().act({ userId: String(userId), cardId, action, body });
  assert.ok(r.ok, `${action}: ${r.code} ${r.reason || ""}`);
}
/** A seeker, a donor and one accepted request. */
async function pair(names = ["Ayesha", "Bilal"]) {
  const seeker = await person(names[0]);
  const donor = await person(names[1]);
  const donorDoc = await asDonor(donor);
  return { seeker, donor, donorDoc, ...(await request(seeker, donorDoc)) };
}
const get = (who, key) => h.call(who, "GET", `/chats/${key}`);
const history = (who, key, q = "") => h.call(who, "GET", `/chats/${key}/messages${q}`);
const post = (who, key, body) => h.call(who, "POST", `/chats/${key}/messages`, { clientId: cid(), ...body });
async function say(who, key, text, extra = {}) {
  const r = await post(who, key, { text, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.message;
}
const list = async (who, q = "") => (await h.call(who, "GET", `/chats${q}`)).body;
const row = async (who, key) => (await list(who)).items.find((i) => i.key === key);
const events = (who, event) => h.emits.filter((e) => e.userId === String(who._id) && e.event === event);
const reset = () => { h.emits.length = 0; h.pushes.length = 0; };
const age = (id, ms, M = h.M.ChatMessage) => M.collection.updateOne({ _id: new (require("mongoose").Types.ObjectId)(id) }, { $set: { createdAt: new Date(Date.now() - ms) } });
const phone = (who, over = {}) => h.M.User.updateOne({ _id: who._id }, { $set: { fcmToken: `token-${who._id}`, chatPushVersion: 2, ...over } });

test("seeker and donor talk in both directions; roles come from the request, also when one person is both", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  let r = await get(p.seeker, p.key);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let c = r.body.conversation;
  assert.equal(c.me.role, "seeker");
  assert.equal(c.other.role, "donor");
  assert.equal(c.other.name, "Bilal Donor");
  assert.equal(c.context.card.method, "simple");
  assert.equal(c.context.card.allowedActions, undefined);
  assert.equal(c.access.write, true);
  assert.deepEqual(c.call, { requestId: p.id, userId: String(p.donor._id) });
  assert.ok(c.context.timeline.some((x) => x.status === "accepted"));

  const m = await say(p.seeker, p.key, "Can you donate today?");
  assert.equal(m.from, "me");
  const back = await say(p.donor, p.key, "Yes, I can.");
  assert.equal(back.from, "me");
  const seen = (await history(p.donor, p.key)).body;
  assert.deepEqual(seen.items.map((x) => [x.from, x.text]), [["them", "Can you donate today?"], ["me", "Yes, I can."]]);
  assert.equal(seen.unread, 1);
  assert.equal(seen.firstUnreadId, m.id);

  // The donor becomes a seeker and the seeker a donor: a second conversation with its own roles
  const swapped = await request(p.donor, await asDonor(p.seeker));
  assert.equal((await get(p.donor, swapped.key)).body.conversation.me.role, "seeker");
  assert.equal((await get(p.donor, p.key)).body.conversation.me.role, "donor");
  const rows = (await list(p.donor)).items;
  assert.deepEqual(new Map(rows.map((x) => [x.key, x.myRole])), new Map([[swapped.key, "seeker"], [p.key, "donor"]]));
  // Changing the app's mode changes nothing
  await h.M.User.updateOne({ _id: p.donor._id }, { $set: { mode: "donor" } });
  assert.equal((await get(p.donor, swapped.key)).body.conversation.me.role, "seeker");
});

test("access: nothing before Accept, nothing for other people, read-only after the end, paused while the donor is busy", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  const stranger = await person("Stranger");
  for (const [m, u, b] of [["GET", "", undefined], ["GET", "/messages", undefined], ["POST", "/messages", { clientId: cid(), text: "hi" }], ["POST", "/read", {}], ["POST", "/block", {}], ["POST", "/clear", {}], ["PATCH", "/state", { pinned: true }]]) {
    assert.equal((await h.call(stranger, m, `/chats/${p.key}${u}`, b)).status, 404, `${m} ${u}`);
  }
  assert.equal((await h.call(null, "GET", `/chats/${p.key}`)).status, 401);
  assert.equal((await get(p.seeker, "r_nope")).status, 404);

  const other = await person("Sana");
  const pending = await request(other, p.donorDoc, { accept: false });
  let r = await post(other, pending.key, { text: "hello" });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "NOT_OPEN");
  assert.equal(await row(other, pending.key), undefined);

  // Busy with another request: chat pauses and nothing of it can be read
  await act(p.donor._id, pending.id, "accept");
  await say(other, pending.key, "Private words");
  await act(p.donor._id, p.id, "choose");
  const c = (await get(other, pending.key)).body.conversation;
  assert.equal(c.access.block, "PAUSED");
  assert.equal((await history(other, pending.key)).status, 403);
  assert.equal((await post(p.donor, pending.key, { text: "x" })).status, 403);
  const paused = await row(p.donor, pending.key);
  assert.equal(paused.last, null);
  assert.equal(paused.unread, 0);

  // Ended: the history stays, new messages and reactions don't
  const m = await say(p.seeker, p.key, "See you there");
  await act(p.donor._id, p.id, "cancel_selection");
  await act(p.seeker._id, p.id, "no_longer_need");
  assert.equal((await get(p.donor, p.key)).body.conversation.access.block, "ENDED");
  assert.equal((await history(p.donor, p.key)).body.items.length, 1);
  assert.equal((await post(p.donor, p.key, { text: "x" })).body.code, "ENDED");
  assert.equal((await h.call(p.donor, "PUT", `/chats/${p.key}/messages/${m.id}/reaction`, { emoji: "👍" })).status, 403);
  assert.equal((await h.call(p.seeker, "PATCH", `/chats/${p.key}/messages/${m.id}`, { text: "changed" })).status, 403);
  assert.ok((await row(p.donor, p.key)).request.final);
  // The other request is open again
  assert.equal((await get(other, pending.key)).body.conversation.access.write, true);
});

test("sending: a retry is stored once; long, empty and wrong messages are refused", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  const body = { clientId: cid(), text: "Once only" };
  const rs = await Promise.all([1, 2, 3].map(() => h.call(p.seeker, "POST", `/chats/${p.key}/messages`, body)));
  assert.deepEqual([...new Set(rs.map((r) => r.status))], [201]);
  assert.equal(new Set(rs.map((r) => r.body.message.id)).size, 1);
  assert.equal(await h.M.ChatMessage.countDocuments({ requestId: p.id }), 1);
  assert.equal((await post(p.seeker, p.key, { text: "   " })).status, 400);
  assert.equal((await post(p.seeker, p.key, { text: "x".repeat(2001) })).body.code, "TOO_LONG");
  assert.equal((await h.call(p.seeker, "POST", `/chats/${p.key}/messages`, { text: "no id" })).status, 400);
  assert.equal((await post(p.seeker, p.key, { location: { latitude: 200, longitude: 0 } })).status, 400);
  await h.M.User.updateOne({ _id: p.seeker._id }, { $set: { chatMutedUntil: new Date(Date.now() + MIN) } });
  assert.equal((await post(p.seeker, p.key, { text: "muted" })).body.code, "CHAT_MUTED");
});

test("edit: own recent text only, marked as edited, earlier texts kept for moderation and never sent out", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  const m = await say(p.seeker, p.key, "Ward 5");
  reset();
  let r = await h.call(p.seeker, "PATCH", `/chats/${p.key}/messages/${m.id}`, { text: "Ward 6" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.message.editedAt);
  const [e] = events(p.donor, "chat:updated");
  assert.equal(e.payload.message.text, "Ward 6");
  assert.equal(e.payload.message.from, "them");
  assert.ok(!JSON.stringify(h.emits).includes("Ward 5"));
  assert.ok(!JSON.stringify((await history(p.donor, p.key)).body).includes("Ward 5"));
  const stored = await h.M.ChatMessage.findById(m.id).lean();
  assert.deepEqual(stored.edits.map((x) => x.text), ["Ward 5"]);
  assert.equal((await h.call(p.donor, "PATCH", `/chats/${p.key}/messages/${m.id}`, { text: "mine" })).status, 403);
  await age(m.id, 16 * MIN);
  r = await h.call(p.seeker, "PATCH", `/chats/${p.key}/messages/${m.id}`, { text: "late" });
  assert.equal(r.body.code, "EDIT_TOO_LATE");
  const loc = (await post(p.seeker, p.key, { location: { latitude: 31.5, longitude: 74.3 } })).body.message;
  assert.equal((await h.call(p.seeker, "PATCH", `/chats/${p.key}/messages/${loc.id}`, { text: "x" })).body.code, "NOT_EDITABLE");
});

test("reply: quotes the message, jumps to it, and shows when the original was deleted; other conversations can't be quoted", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  const q = await pair(["Nadia", "Omar"]);
  const first = await say(p.seeker, p.key, "Which gate?");
  const elsewhere = await say(q.seeker, q.key, "Secret");
  for (let i = 0; i < 6; i += 1) await say(p.donor, p.key, `filler ${i}`);
  const r = await say(p.donor, p.key, "Gate 2", { replyTo: first.id });
  assert.deepEqual([r.replyTo.text, r.replyTo.id, r.replyTo.senderName], ["Which gate?", first.id, "Ayesha"]);
  assert.equal((await post(p.donor, p.key, { text: "x", replyTo: elsewhere.id })).body.code, "REPLY_GONE");
  const page = (await history(p.donor, p.key, "?limit=3")).body;
  assert.ok(!page.items.some((x) => x.id === first.id));
  const jump = (await history(p.donor, p.key, `?before=${page.nextCursor}&until=${first.id}`)).body;
  assert.equal(jump.items[0].id, first.id);
  assert.equal(jump.hasMore, false);
  await h.call(p.seeker, "DELETE", `/chats/${p.key}/messages/${first.id}?scope=everyone`);
  const last = (await history(p.donor, p.key)).body.items.at(-1);
  assert.deepEqual(last.replyTo, { id: first.id, deleted: true });
});

test("reactions: one per person, changed or removed, also at the same moment", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  const m = await say(p.seeker, p.key, "Thank you");
  const react = (who, emoji) => h.call(who, "PUT", `/chats/${p.key}/messages/${m.id}/reaction`, { emoji });
  await Promise.all([react(p.donor, "👍"), react(p.seeker, "🙏"), react(p.donor, "❤️"), react(p.donor, "❤️")]);
  await react(p.donor, "❤️");
  let now = (await history(p.seeker, p.key)).body.items[0].reactions;
  assert.equal(now.length, 2);
  assert.equal(now.find((x) => x.userId === String(p.donor._id)).emoji, "❤️");
  assert.equal(now.find((x) => x.userId === String(p.donor._id)).name, "Bilal Donor");
  assert.ok(events(p.seeker, "chat:updated").length);
  await react(p.donor, null);
  now = (await history(p.seeker, p.key)).body.items[0].reactions;
  assert.equal(now.length, 1);
  assert.equal((await react(p.donor, "🍕")).status, 400);
});

test("delete: for me hides it for me only; for everyone leaves a tombstone and keeps the evidence", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  const a = await say(p.seeker, p.key, "Hide this");
  const b = await say(p.seeker, p.key, "Take this back");
  const del = (who, id, scope = "") => h.call(who, "DELETE", `/chats/${p.key}/messages/${id}${scope}`);
  assert.equal((await del(p.donor, a.id)).status, 200);
  assert.deepEqual((await history(p.donor, p.key)).body.items.map((x) => x.id), [b.id]);
  assert.equal((await history(p.seeker, p.key)).body.items.length, 2);
  assert.equal((await del(p.donor, b.id, "?scope=everyone")).status, 403);
  reset();
  assert.equal((await del(p.seeker, b.id, "?scope=everyone")).status, 200);
  assert.equal(events(p.donor, "chat:updated")[0].payload.message.type, "deleted");
  for (const who of [p.donor, p.seeker]) {
    const x = (await history(who, p.key)).body.items.at(-1);
    assert.equal(x.type, "deleted");
    assert.equal(x.text, "");
  }
  assert.equal((await h.M.ChatMessage.findById(b.id).lean()).text, "Take this back");
  assert.equal((await row(p.donor, p.key)).last.type, "deleted");
  await age(a.id, 61 * MIN);
  assert.equal((await del(p.seeker, a.id, "?scope=everyone")).body.code, "DELETE_TOO_LATE");
});

test("photos: private to the two people, refused when they aren't photos, gone after deletion", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  const form = (buf, type) => { const f = h.fileForm(buf, type, "a.png"); f.append("clientId", cid()); f.append("text", "The report"); return f; };
  const r = await h.call(p.seeker, "POST", `/chats/${p.key}/messages`, form(h.PNG, "image/png"));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const m = r.body.message;
  assert.equal(m.type, "image");
  assert.ok(m.image.path.startsWith(`/chats/${p.key}/`));
  assert.ok(!JSON.stringify(m).includes("publicId"));
  const load = (who) => fetch(h.base + m.image.path, { headers: who ? { "x-test-user": String(who._id) } : {} });
  const ok = await load(p.donor);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("cache-control"), /no-store/);
  assert.equal((await load(await person("Eve"))).status, 404);
  assert.equal((await load(null)).status, 401);
  assert.equal((await h.call(p.seeker, "POST", `/chats/${p.key}/messages`, form(h.PDF, "image/png"))).status, 400);
  assert.equal((await h.call(p.seeker, "POST", `/chats/${p.key}/messages`, form(Buffer.alloc(5 * 1024 * 1024 + 1), "image/png"))).status, 413);
  await h.call(p.seeker, "DELETE", `/chats/${p.key}/messages/${m.id}?scope=everyone`);
  assert.equal((await load(p.donor)).status, 404);
});

test("location: only what was sent; a live share moves for the two people, stops on request, on a block and when it expires", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  const one = (await post(p.seeker, p.key, { location: { latitude: 31.52, longitude: 74.35, label: "Mayo Hospital, Lahore" } })).body.message;
  assert.deepEqual([one.type, one.location.label, one.location.isLive], ["location", "Mayo Hospital, Lahore", false]);
  const share = async () => (await post(p.donor, p.key, { location: { latitude: 31.5, longitude: 74.3, isLive: true, durationMinutes: 15 } })).body.message;
  let live = await share();
  assert.equal(live.location.isLive, true);
  const move = (who, id) => h.call(who, "PATCH", `/chats/${p.key}/messages/${id}/location`, { latitude: 31.6, longitude: 74.4 });
  reset();
  assert.equal((await move(p.donor, live.id)).status, 200);
  assert.equal(events(p.seeker, "chat_location_update")[0].payload.latitude, 31.6);
  assert.equal(new Set(h.emits.map((e) => e.userId)).size, 2);
  assert.equal((await move(p.seeker, live.id)).status, 404);
  assert.equal((await h.call(p.donor, "POST", `/chats/${p.key}/messages/${live.id}/stop-location`, {})).body.message.location.isLive, false);
  assert.equal((await move(p.donor, live.id)).status, 404);
  live = await share();
  await h.M.ChatMessage.updateOne({ _id: live.id }, { $set: { "location.expiresAt": new Date(Date.now() - 1000) } });
  assert.equal((await move(p.donor, live.id)).status, 410);
  live = await share();
  await h.call(p.seeker, "POST", `/chats/${p.key}/block`, {});
  assert.equal((await h.M.ChatMessage.findById(live.id).lean()).location.isLive, false);
  assert.equal((await move(p.donor, live.id)).status, 403);
});

test("block: stops every way of reaching the other person, keeps the history, never says who blocked, and can be undone", async (t) => {
  if (h.skip(t)) return;
  const hub = require("../services/chat/hub");
  const p = await pair();
  const m = await say(p.donor, p.key, "Hello");
  h.online.add(String(p.donor._id));
  assert.equal((await get(p.seeker, p.key)).body.conversation.other.presence.online, true);
  reset();
  assert.equal((await h.call(p.seeker, "POST", `/chats/${p.key}/block`, {})).status, 200);
  for (const who of [p.seeker, p.donor]) assert.ok(events(who, "chat:context").some((e) => e.payload.key === p.key));
  const mine = (await get(p.seeker, p.key)).body.conversation;
  const theirs = (await get(p.donor, p.key)).body.conversation;
  assert.deepEqual([mine.access.block, mine.blockedByMe, mine.call], ["BLOCKED_BY_ME", true, null]);
  assert.deepEqual([theirs.access.block, theirs.blockedByMe, theirs.call, theirs.other.presence], ["UNAVAILABLE", false, null, null]);
  for (const who of [p.seeker, p.donor]) {
    assert.equal((await post(who, p.key, { text: "x" })).status, 403);
    assert.equal((await h.call(who, "PUT", `/chats/${p.key}/messages/${m.id}/reaction`, { emoji: "👍" })).status, 403);
    assert.equal((await history(who, p.key)).body.items.length, 1);
    assert.equal(await hub.typing(String(who._id), p.key, true), false);
    // The first chat API
    assert.equal((await h.call(who, "POST", `/chat/${p.id}/messages`, { text: "x" })).status, 403);
  }
  assert.equal((await row(p.donor, p.key)).access.block, "UNAVAILABLE");
  const audience = await require("../services/presenceAudience").presenceAudience(String(p.donor._id));
  assert.ok(!audience.includes(String(p.seeker._id)));
  // The blocked person can't lift it
  await h.call(p.donor, "DELETE", `/chats/${p.key}/block`);
  assert.equal((await post(p.donor, p.key, { text: "x" })).status, 403);
  await h.call(p.seeker, "DELETE", `/chats/${p.key}/block`);
  assert.equal((await post(p.donor, p.key, { text: "Back" })).status, 201);
  h.online.clear();
});

test("clear and delete conversation: one person's view, with undo, correct unread counts and new messages after it", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  await say(p.donor, p.key, "one");
  await say(p.donor, p.key, "two");
  assert.equal((await row(p.seeker, p.key)).unread, 2);
  reset();
  let r = await h.call(p.seeker, "POST", `/chats/${p.key}/clear`, {});
  assert.equal(r.status, 200);
  assert.ok(r.body.undoUntil);
  assert.equal(events(p.seeker, "chat:cleared").length, 1); // the person's other devices
  assert.equal(events(p.donor, "chat:cleared").length, 0);
  let mine = await row(p.seeker, p.key);
  assert.deepEqual([mine.last, mine.unread], [null, 0]);
  assert.equal((await history(p.seeker, p.key)).body.items.length, 0);
  assert.equal((await history(p.donor, p.key)).body.items.length, 2);
  r = await h.call(p.seeker, "POST", `/chats/${p.key}/clear`, { undo: true });
  assert.equal(r.status, 200);
  assert.equal((await history(p.seeker, p.key)).body.items.length, 2);
  assert.equal((await row(p.seeker, p.key)).unread, 2);
  assert.equal((await h.call(p.seeker, "POST", `/chats/${p.key}/clear`, { undo: true })).status, 409);

  assert.equal((await h.call(p.seeker, "DELETE", `/chats/${p.key}`)).status, 200);
  assert.equal(await row(p.seeker, p.key), undefined);
  assert.ok(await row(p.donor, p.key));
  await tick(5);
  await say(p.donor, p.key, "three");
  mine = await row(p.seeker, p.key);
  assert.deepEqual([mine.last.text, mine.unread], ["three", 1]);
  assert.deepEqual((await history(p.seeker, p.key)).body.items.map((x) => x.text), ["three"]);
  assert.equal(await h.M.ChatMessage.countDocuments({ requestId: p.id }), 3);
});

test("the list: pinned first, latest next, filters, search, archive, mute, and pages without gaps", async (t) => {
  if (h.skip(t)) return;
  const seeker = await person("Zara");
  const chats = [];
  for (let i = 0; i < 4; i += 1) {
    const d = await person(`Friend${i}`);
    const doc = await asDonor(d);
    const r = await request(seeker, doc);
    await say(d, r.key, `hello ${i}`);
    await tick(3);
    chats.push({ d, ...r });
  }
  assert.deepEqual((await list(seeker)).items.map((x) => x.key), chats.map((c) => c.key).reverse());
  const state = (key, body) => h.call(seeker, "PATCH", `/chats/${key}/state`, body);
  assert.equal((await state(chats[0].key, { pinned: true })).status, 200);
  const p1 = await list(seeker, "?limit=2");
  const p2 = await list(seeker, `?limit=2&cursor=${p1.nextCursor}`);
  assert.deepEqual([...p1.items, ...p2.items].map((x) => x.key), [chats[0], chats[3], chats[2], chats[1]].map((c) => c.key));
  assert.deepEqual([p1.hasMore, p2.hasMore, p1.total], [true, false, 4]);
  await h.call(seeker, "POST", `/chats/${chats[3].key}/read`, {});
  assert.equal((await list(seeker, "?filter=unread")).items.length, 3);
  assert.deepEqual((await list(seeker, "?q=friend2")).items.map((x) => x.key), [chats[2].key]);
  const ref = (await row(seeker, chats[1].key)).reference;
  assert.deepEqual((await list(seeker, `?q=%23${ref}`)).items.map((x) => x.key), [chats[1].key]);
  await state(chats[1].key, { archived: true });
  assert.equal(await row(seeker, chats[1].key), undefined);
  assert.equal((await list(seeker, "?filter=archived")).items.length, 1);
  const sum = (await h.call(seeker, "GET", "/chats/summary")).body;
  assert.deepEqual([sum.unreadChats, sum.unreadMessages, sum.unreadKeys.length], [2, 2, 3]);
  assert.ok((await state(chats[2].key, { mute: "8h" })).body.state.mutedUntil);
  assert.equal((await state(chats[2].key, { mute: "off" })).body.state.mutedUntil, null);
  assert.equal((await list(seeker, "?cursor=bad")).code, "BAD_CURSOR");
  // Nobody else sees these settings
  assert.equal((await row(chats[0].d, chats[0].key)).state.pinned, false);
});

test("ticks: sent, delivered when the app connects or shows a push, read when opened, on every device", async (t) => {
  if (h.skip(t)) return;
  const hub = require("../services/chat/hub");
  const p = await pair();
  const m = await say(p.seeker, p.key, "Hi");
  assert.deepEqual([m.deliveredAt, m.readAt], [null, null]);
  reset();
  await hub.delivered(String(p.donor._id));
  assert.equal(events(p.seeker, "chat:receipt")[0].payload.type, "delivered");
  let got = (await history(p.seeker, p.key)).body.items[0];
  assert.ok(got.deliveredAt && !got.readAt);
  reset();
  await h.call(p.donor, "POST", `/chats/${p.key}/read`, {});
  assert.equal(events(p.seeker, "chat:receipt")[0].payload.type, "read");
  assert.equal(events(p.donor, "chat:state")[0].payload.unread, 0);
  got = (await history(p.seeker, p.key)).body.items[0];
  assert.ok(got.readAt);
  h.online.add(String(p.donor._id));
  assert.ok((await say(p.seeker, p.key, "Online now")).deliveredAt);
  h.viewing.add(`${p.donor._id}:${p.key}`);
  assert.ok((await say(p.seeker, p.key, "Looking now")).readAt);
  h.viewing.clear();
  h.online.clear();
});

test("notifications: one per conversation with the unread lines, no second one while viewing or muted, removed when read", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  const q = await request(await person("Hina"), p.donorDoc);
  const hina = await h.M.User.findOne({ name: "Hina" });
  await phone(p.donor);
  reset();
  await say(p.seeker, p.key, "First");
  await say(p.seeker, p.key, "Second");
  await say(hina, q.key, "Other chat");
  await tick(150);
  assert.equal(h.pushes.length, 3);
  const [, b, c] = h.pushes;
  assert.equal(b.notification, undefined);
  assert.deepEqual([b.data.type, b.data.key, b.data.name, b.data.unread, b.data.alert], ["chat_v2", p.key, "Ayesha", "2", "0"]);
  assert.deepEqual(JSON.parse(b.data.lines).map((l) => l.t), ["First", "Second"]);
  assert.deepEqual([c.data.key, c.data.name, c.data.unread, c.data.alert], [q.key, "Hina", "1", "1"]);
  // Read on any device: the notification goes away
  reset();
  await h.call(p.donor, "POST", `/chats/${p.key}/read`, {});
  await tick();
  assert.deepEqual(h.pushes.map(({ data: { at, seq, ...rest } }) => ({ ...rest, timed: Number(at) > 0 && Number(seq) > Number(c.data.seq) - 60000 })), [{ type: "chat_read", key: p.key, timed: true }]);
  // On screen
  h.viewing.add(`${p.donor._id}:${p.key}`);
  reset();
  await say(p.seeker, p.key, "You see this");
  await tick();
  assert.equal(h.pushes.length, 0);
  h.viewing.clear();
  // Deleted for everyone: its text leaves the notification
  const m = await say(p.seeker, p.key, "Oops");
  await tick();
  reset();
  await h.call(p.seeker, "DELETE", `/chats/${p.key}/messages/${m.id}?scope=everyone`);
  await tick(150);
  assert.equal(h.pushes.at(-1).data.type, "chat_read");
  // Muted, then previews off, then chat messages off
  await h.call(p.donor, "PATCH", `/chats/${p.key}/state`, { mute: "always" });
  reset();
  await say(p.seeker, p.key, "Quiet");
  await tick();
  assert.equal(h.pushes.length, 0);
  await h.call(p.donor, "PATCH", `/chats/${p.key}/state`, { mute: "off" });
  await phone(p.donor, { "notificationPrefs.messagePreviews": false });
  await say(p.seeker, p.key, "Hidden words");
  await tick(150);
  assert.equal(h.pushes.length, 1);
  assert.ok(!JSON.stringify(h.pushes).includes("Hidden words") && !JSON.stringify(h.pushes).includes("Quiet"));
  await phone(p.donor, { "notificationPrefs.chatMessages": false });
  reset();
  await say(p.seeker, p.key, "Nothing");
  await tick();
  assert.equal(h.pushes.length, 0);
});

test("notifications: every signed-in phone gets them, under its own session, and a signed-out one doesn't", async (t) => {
  if (h.skip(t)) return;
  const p = await pair(["Farah", "Gul"]);
  const sessions = require("../utils/sessionService");
  const devices = require("../services/callDevices");
  const Session = require("../models/sessionModel");
  const add = async (token, platform) => {
    const s = await sessions.startSession(p.donor, { headers: {} });
    const { sid } = require("jsonwebtoken").decode(s.token);
    const { key } = await devices.register({ sessionId: sid, fcmToken: token, platform });
    return { sid: String(sid), key };
  };
  const [a, b, c] = [await add("phone-aaaa", "android"), await add("tablet-bbbb", "android"), await add("iphone-cccc", "ios")];
  // The account's own token is one of these phones: not a second notification there
  await phone(p.donor, { fcmToken: "tablet-bbbb", chatPushVersion: 0 });
  reset();
  await say(p.seeker, p.key, "Hello all");
  await tick(150);
  const by = (token) => h.pushes.filter((m) => m.token === token);
  assert.deepEqual([by("phone-aaaa").length, by("tablet-bbbb").length, by("iphone-cccc").length], [1, 1, 1]);
  assert.deepEqual([by("phone-aaaa")[0].data.to, by("tablet-bbbb")[0].data.to], [a.sid, b.sid]);
  assert.equal(by("phone-aaaa")[0].notification, undefined);
  assert.equal(by("phone-aaaa")[0].android.priority, "high");
  assert.equal(by("iphone-cccc")[0].notification.body, "Hello all");
  // The session of the tablet ends: nothing goes there, although the account still names its token
  await Session.updateOne({ _id: b.sid }, { $set: { revokedAt: new Date() } });
  reset();
  await say(p.seeker, p.key, "Second");
  await tick(150);
  assert.deepEqual([by("phone-aaaa").length, by("tablet-bbbb").length, by("iphone-cccc").length], [1, 0, 1]);
  assert.equal((await fetch(`${h.base}/chats/notifications`, { headers: { "x-call-key": b.key } })).status, 401);
  // A phone that Google no longer knows is forgotten
  require("../services/chat/push").setSenders({ fcm: async (m) => { if (m.token === "phone-aaaa") throw Object.assign(new Error("gone"), { code: "messaging/registration-token-not-registered" }); h.pushes.push(m); } });
  await say(p.seeker, p.key, "Third");
  await tick(150);
  assert.equal((await Session.findById(a.sid).lean()).callFcmToken, undefined);
  require("../services/chat/push").setSenders({ fcm: async (m) => h.pushes.push(m) });
});

test("notifications: a push that fails for a moment is sent again, and later ones always have a higher number", async (t) => {
  if (h.skip(t)) return;
  const p = await pair(["Iqra", "Junaid"]);
  await phone(p.donor);
  reset();
  let fails = 1;
  require("../services/chat/push").setSenders({ fcm: async (m) => { if (fails-- > 0) throw Object.assign(new Error("later"), { code: "messaging/server-unavailable" }); h.pushes.push(m); } });
  await say(p.seeker, p.key, "One");
  await tick(1300);
  assert.equal(h.pushes.length, 1);
  await Promise.all([1, 2, 3, 4].map((n) => say(p.seeker, p.key, `At once ${n}`)));
  await tick(200);
  const pushes = h.pushes.slice().sort((x, y) => Number(x.data.seq) - Number(y.data.seq));
  assert.equal(new Set(pushes.map((m) => m.data.seq)).size, 5);
  assert.equal(pushes.at(-1).data.unread, "5", "the highest number knows every message");
  assert.equal(h.pushes.filter((m) => m.data.alert === "1").length, 1, "one sound for messages that arrive together");
  require("../services/chat/push").setSenders({ fcm: async (m) => h.pushes.push(m) });
});

test("notifications: when the newest of several unread messages is deleted, a newer push takes it away", async (t) => {
  if (h.skip(t)) return;
  const p = await pair(["Kiran", "Laiba"]);
  await phone(p.donor);
  await say(p.seeker, p.key, "Stays");
  const m = await say(p.seeker, p.key, "Wrong chat, sorry");
  await tick(150);
  const before = h.pushes.at(-1).data;
  await h.call(p.seeker, "DELETE", `/chats/${p.key}/messages/${m.id}?scope=everyone`);
  await tick(150);
  const after = h.pushes.at(-1).data;
  assert.ok(Number(after.seq) > Number(before.seq) && Number(after.at) < Number(before.at));
  assert.deepEqual([JSON.parse(after.lines).map((l) => l.t), after.unread, after.alert], [["Stays"], "1", "0"]);
});

test("after being offline a phone gets its unread conversations as they are now, and only those it may see", async (t) => {
  if (h.skip(t)) return;
  const p = await pair(["Mina", "Nadeem"]);
  const [omar, parveen, qasim] = [await person("Omar"), await person("Parveen"), await person("Qasim")];
  const [q, r, s] = [await request(omar, p.donorDoc), await request(parveen, p.donorDoc), await request(qasim, p.donorDoc)];
  await phone(p.donor);
  await say(p.seeker, p.key, "One");
  await say(p.seeker, p.key, "Two");
  await say(omar, q.key, "Read elsewhere");
  await say(parveen, r.key, "Muted later");
  const gone = await say(qasim, s.key, "Taken back");
  await tick(150);
  await h.call(p.donor, "POST", `/chats/${q.key}/read`, {});
  await h.call(p.donor, "PATCH", `/chats/${r.key}/state`, { mute: "always" });
  await h.call(qasim, "DELETE", `/chats/${s.key}/messages/${gone.id}?scope=everyone`);
  await tick(150);
  const now = async () => (await h.call(p.donor, "GET", "/chats/notifications")).body;
  const got = await now();
  assert.deepEqual(got.items.map((i) => [i.type, i.key, i.name, i.unread, JSON.parse(i.lines).map((l) => l.t)]), [["chat_v2", p.key, "Mina", "2", ["One", "Two"]]]);
  assert.ok(Number(got.items[0].seq) > 0 && got.at > 0);
  await tick(100);
  assert.equal((await h.call(p.seeker, "GET", `/chats/${p.key}/messages`)).body.items.every((m) => m.deliveredAt), true, "the sender sees that they arrived");
  assert.deepEqual((await h.call(p.seeker, "GET", "/chats/notifications")).body.items, []);
  // Hidden previews hold here too, and switching chat notifications off leaves nothing
  await phone(p.donor, { "notificationPrefs.messagePreviews": false });
  assert.ok(!JSON.stringify(await now()).includes("Two"));
  await phone(p.donor, { "notificationPrefs.chatMessages": false });
  assert.deepEqual((await now()).items, []);
});

test("app versions before the shared chat: their messages arrive here, get one grouped notification, and see ours", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  await h.M.User.updateOne({ _id: p.donor._id }, { $set: { fcmToken: "old-phone" } });
  reset();
  const r = await h.call(p.seeker, "POST", `/chat/${p.id}/messages`, { text: "From the old app" });
  assert.equal(r.status, 201);
  await tick(150);
  assert.equal(events(p.donor, "chat:message")[0].payload.message.text, "From the old app");
  assert.equal(h.pushes.length, 1);
  assert.equal(h.pushes[0].android.notification.tag, p.key);
  assert.equal(h.pushes[0].data.type, "chat");
  const m = await say(p.donor, p.key, "From the new app");
  assert.equal(events(p.seeker, "chat_message")[0].payload.message.text, "From the new app");
  await h.call(p.donor, "PATCH", `/chats/${p.key}/messages/${m.id}`, { text: "Edited" });
  const old = await h.call(p.seeker, "GET", `/chat/${p.id}/messages`);
  assert.deepEqual(old.body.messages.map((x) => x.text), ["From the old app", "Edited"]);
  assert.ok(!JSON.stringify(old.body).includes("From the new app"));
});

test("typing and watching: only for the people in the conversation; online status can be switched off", async (t) => {
  if (h.skip(t)) return;
  const hub = require("../services/chat/hub");
  const p = await pair();
  const eve = await person("Eve");
  reset();
  assert.equal(await hub.typing(String(p.seeker._id), p.key, true), true);
  assert.equal(events(p.donor, "chat:typing").length, 1);
  assert.equal(events(p.seeker, "chat:typing").length, 0);
  assert.equal(await hub.typing(String(eve._id), p.key, true), false);
  assert.equal(await hub.canView(String(eve._id), p.key), false);
  assert.equal(await hub.canView(String(p.donor._id), p.key), true);
  h.online.add(String(p.donor._id));
  assert.equal((await row(p.seeker, p.key)).other.online, true);
  await h.M.User.updateOne({ _id: p.donor._id }, { $set: { "notificationPrefs.onlineStatus": false } });
  assert.equal((await get(p.seeker, p.key)).body.conversation.other.presence, null);
  assert.equal((await row(p.seeker, p.key)).other.online, false);
  assert.deepEqual(await require("../services/presenceAudience").presenceAudience(String(p.donor._id)), [String(p.donor._id)]);
  h.online.clear();
});

test("reports and moderation: a report keeps the words; staff need a report or a written reason to open a private chat", async (t) => {
  if (h.skip(t)) return;
  const p = await pair();
  const admin = await h.makeAdmin("platform_admin");
  const m = await say(p.donor, p.key, "Send me money first");
  await say(p.seeker, p.key, "No");
  await tick();
  await h.M.ChatFlag.deleteMany({ requestId: p.id }); // the automatic check may have flagged it
  const all = await h.call(admin, "GET", "/admin/chats?limit=50");
  assert.equal(all.status, 200, JSON.stringify(all.body));
  const rows = all.body.conversations;
  assert.equal(rows.find((x) => x.requestId === p.id).lastText, undefined);
  let r = await h.call(admin, "GET", `/admin/chats/${p.id}`);
  assert.equal(r.body.code, "REASON_REQUIRED");
  assert.equal((await h.call(admin, "GET", `/admin/chats/${p.id}?reason=Support%20ticket%2042`)).status, 200);
  const report = (who, body) => h.call(who, "POST", `/chats/${p.key}/report`, body);
  assert.equal((await report(p.donor, { messageId: m.id, reason: "scam" })).status, 404); // own message
  assert.equal((await report(p.seeker, { messageId: m.id, reason: "nonsense" })).status, 400);
  assert.equal((await report(p.seeker, { messageId: m.id, reason: "scam" })).status, 201);
  assert.equal((await report(p.seeker, { messageId: m.id, reason: "scam" })).body.duplicate, true);
  await h.call(p.donor, "DELETE", `/chats/${p.key}/messages/${m.id}?scope=everyone`);
  r = await h.call(admin, "GET", `/admin/chats/${p.id}`);
  assert.equal(r.status, 200);
  const kept = r.body.messages.find((x) => x._id === m.id);
  assert.deepEqual([kept.deletedForEveryone, kept.text], [true, "Send me money first"]);
  assert.equal(r.body.flags[0].text, "Send me money first");
});

test("the same functions for a request to a blood bank: context, sides, reactions, replies, edits and quiet notifications", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await h.approvedOrg(admin);
  const seeker = await person("Imran");
  const res = await h.bloodRequest(s, seeker);
  const opened = await h.call(seeker, "POST", "/conversations/open", { kind: "bloodbank_request", refId: String(res._id) });
  const id = opened.body.conversation.id;
  const [mine, theirs] = [`s_${id}`, `o_${id}`];
  await phone(s.user);
  await phone(seeker);
  reset();
  const m = await say(seeker, mine, "Is it ready? My father is very ill.");
  await tick(150);
  assert.ok(h.pushes.length >= 1 && h.pushes.every((x) => x.data.key === theirs));
  assert.ok(!JSON.stringify(h.pushes).includes("father"));
  assert.equal((await get(seeker, theirs)).status, 404); // not staff
  assert.equal((await get(s.user, mine)).status, 404); // not the person
  const c = (await get(seeker, mine)).body.conversation;
  assert.deepEqual([c.context.type, c.context.title, c.other.role, c.call], ["service", "O+ blood, 2 units", "bloodbank", null]);
  const reply = await say(s.user, theirs, "Yes, please come.", { replyTo: m.id });
  assert.equal(reply.replyTo.text, "Is it ready? My father is very ill.");
  assert.equal((await h.call(seeker, "PUT", `/chats/${mine}/messages/${reply.id}/reaction`, { emoji: "🙏" })).status, 200);
  assert.equal((await h.call(s.user, "PATCH", `/chats/${theirs}/messages/${reply.id}`, { text: "Yes, come before 6." })).status, 200);
  const seen = (await history(seeker, mine)).body.items;
  assert.deepEqual([seen[1].text, seen[1].from, seen[1].reactions.length, !!seen[1].editedAt], ["Yes, come before 6.", "them", 1, true]);
  const r = (await list(seeker)).items.find((x) => x.key === mine);
  assert.deepEqual([r.service.title, r.unread, r.last.text], ["O+ blood, 2 units", 1, "Yes, come before 6."]);
  assert.equal((await h.call(s.user, "POST", `/chats/${theirs}/clear`, {})).status, 403); // a shared inbox
  await h.call(seeker, "POST", `/chats/${mine}/read`, {});
  assert.equal((await list(seeker)).items.find((x) => x.key === mine).unread, 0);
  assert.equal((await h.call(seeker, "POST", `/chats/${mine}/clear`, {})).status, 200);
  assert.equal((await history(seeker, mine)).body.items.length, 0);
  assert.equal((await history(s.user, theirs)).body.items.length, 2);
  assert.equal((await h.call(seeker, "POST", `/chats/${mine}/block`, {})).status, 200);
  assert.equal((await post(s.user, theirs, { text: "x" })).status, 403);
  assert.equal((await get(seeker, mine)).body.conversation.blockedByMe, true);
});

test("two hundred conversations and a long history stay quick and paged", async (t) => {
  if (h.skip(t)) return;
  const { Types } = require("mongoose");
  const { DonationRequest } = require("../models/formModel");
  const p = await pair(["Big", "List"]);
  const base = await DonationRequest.findById(p.id).lean();
  const cards = Array.from({ length: 200 }, (_, i) => ({ ...base, _id: new Types.ObjectId(), v2OpenPair: undefined, lc: { ...base.lc, parentRequestId: undefined, unitId: undefined, idempotencyKey: undefined }, updatedAt: new Date(Date.now() - i * 1000) }));
  await DonationRequest.collection.insertMany(cards);
  const at = Date.now();
  await h.M.ChatMessage.collection.insertMany(cards.flatMap((c, i) => Array.from({ length: 20 }, (_, j) => ({ requestId: c._id, senderId: p.donor._id, receiverId: p.seeker._id, text: `m${i}-${j}`, isRead: false, deletedFor: [], deletedForEveryone: false, createdAt: new Date(at - i * 1000 - j * 10), updatedAt: new Date() }))));
  const t0 = Date.now();
  const first = await list(p.seeker, "?limit=20");
  const took = Date.now() - t0;
  assert.equal(first.items.length, 20);
  assert.equal(first.total, 201);
  assert.ok(took < 3000, `the first page took ${took} ms`);
  const page = (await history(p.seeker, `r_${cards[0]._id}`, "?limit=15")).body;
  assert.deepEqual([page.items.length, page.hasMore], [15, true]);
  const rest = (await history(p.seeker, `r_${cards[0]._id}`, `?limit=15&before=${page.nextCursor}`)).body;
  assert.deepEqual([rest.items.length, rest.hasMore], [5, false]);
  t.diagnostic(`first page of 201 conversations with 4,000 messages: ${took} ms`);
});
