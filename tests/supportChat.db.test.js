// Help Chat from both sides on a real MongoDB: one copy of a retried message, read ticks and
// "resolved". Needs a mongod binary; where it is missing the tests are skipped with the reason.
const test = require("node:test");
const assert = require("node:assert/strict");

let mongod, mongoose, skipReason, user, app, staff, M;
const sent = [];
const links = [];

const stub = (file, exports) => {
  const id = require.resolve(file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
test.before(async () => {
  try {
    mongod = await require("mongodb-memory-server-core").MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${err.message}`.slice(0, 200);
    return;
  }
  stub("../services/socketService", { emitToUser: (id, event, payload) => sent.push({ to: String(id), event, payload }), emitToAdmins: (event, payload) => sent.push({ to: "staff", event, payload }) });
  stub("../controllers/notificationController", { createNotification: async (n) => void links.push(n.link) });
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "chat" });
  M = require("../models/supportMessageModel");
  await M.SupportMessage.syncIndexes();
  app = require("../controllers/supportController");
  staff = require("../controllers/admin/supportController");
});
test.beforeEach(async () => {
  if (skipReason) return;
  sent.length = 0;
  links.length = 0;
  user = await require("../models/userMode").create({ name: "Hina", email: `${Math.random()}@test.local`, isVerified: true });
});
test.after(async () => {
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const call = (handler, req) =>
  new Promise((ok) => {
    const res = { status: (code) => ({ json: (body) => ok({ code, ...body }) }), json: (body) => ok({ code: 200, ...body }) };
    void handler(req, res);
  });
const me = (body = {}) => ({ user: { id: String(user._id), name: "Hina" }, body });
const agent = (body = {}) => ({ params: { userId: String(user._id) }, body, admin: { _id: new mongoose.Types.ObjectId(), name: "Sara" } });
const live = (t, name, fn) => t(name, async (ctx) => (skipReason ? ctx.skip(skipReason) : fn()));
const mine = (event) => sent.filter((s) => s.to === String(user._id) && s.event === event).map((s) => s.payload);

live(test, "a retried message is stored and announced once", async () => {
  const first = await call(app.sendMyMessage, me({ text: "Hello", clientId: "c1" }));
  const again = await call(app.sendMyMessage, me({ text: "Hello", clientId: "c1" }));
  assert.equal(first.code, 201);
  assert.equal(again.code, 200);
  assert.equal(String(again.message._id), String(first.message._id));
  assert.equal(await M.SupportMessage.countDocuments({ userId: user._id }), 1);
  assert.equal(sent.filter((s) => s.event === "support:new_message").length, 1);
  assert.equal((await M.SupportConversation.findOne({ userId: user._id })).unreadByAdmin, 1);
});

live(test, "the same send arriving twice at once is stored once, and both get it back", async () => {
  const both = await Promise.all([1, 2, 3].map(() => call(app.sendMyMessage, me({ text: "Hello", clientId: "c1" }))));
  assert.equal(new Set(both.map((r) => String(r.message._id))).size, 1);
  assert.equal(await M.SupportMessage.countDocuments({ userId: user._id }), 1);
});

live(test, "older apps send no clientId and can repeat a message", async () => {
  for (const clientId of [undefined, "", 7, "x".repeat(65)]) assert.equal((await call(app.sendMyMessage, me({ text: "Hello", clientId }))).code, 201);
  assert.equal(await M.SupportMessage.countDocuments({ userId: user._id }), 4);
});

live(test, "opening the thread tells the person their messages were read, once", async () => {
  await call(app.sendMyMessage, me({ text: "Hello" }));
  await call(staff.getThread, agent());
  await call(staff.getThread, agent());
  assert.equal(mine("support_read").length, 1);
  const thread = await call(app.getMyThread, me());
  assert.equal(new Date(thread.messages[0].readAt).getTime(), new Date(mine("support_read")[0].at).getTime());
});

live(test, "resolved is reported until the person writes again", async () => {
  assert.equal((await call(app.getMyThread, me())).resolved, false);
  await call(app.sendMyMessage, me({ text: "Hello" }));
  await call(staff.markResolved, agent());
  assert.equal((await call(app.getMyThread, me())).resolved, true);
  assert.equal(mine("support_resolved").length, 1);
  await call(app.sendMyMessage, me({ text: "One more thing" }));
  assert.equal((await call(app.getMyThread, me())).resolved, false);
});

live(test, "a staff note stays private, and the reply's notification opens the chat", async () => {
  await call(app.sendMyMessage, me({ text: "Hello" }));
  await call(staff.addNote, agent({ text: "private" }));
  await call(staff.reply, agent({ text: "Hi" }));
  assert.deepEqual((await call(app.getMyThread, me())).messages.map((m) => m.text), ["Hello", "Hi"]);
  assert.deepEqual(links, ["/help-center?chat=1"]);
});
