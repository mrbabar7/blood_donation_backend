// The shared chat end to end: a real Socket.IO server with signed-in clients on several
// devices, the real /chats routes and a real MongoDB. Only the push sender is captured.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.PRESENCE_OFFLINE_GRACE_MS = "10";
const jwt = require("jsonwebtoken");
const { io } = require("socket.io-client");

let mongod = null;
let mongoose = null;
let skipReason = null;
let server = null;
let base = "";
const M = {};
const clients = [];
const pushes = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Waits until `fn` is true, up to 2 seconds. */
async function until(fn, what) {
  for (let i = 0; i < 100; i += 1) {
    if (await fn()) return;
    await wait(20);
  }
  assert.fail(`timed out: ${what}`);
}

test.before(async () => {
  try {
    mongod = await require("mongodb-memory-server-core").MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${(err && err.message) || err}`.slice(0, 200);
    return;
  }
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "chatsockets" });
  M.User = require("../models/userMode");
  M.Session = require("../models/sessionModel");
  Object.assign(M, require("../models/formModel"));
  M.Message = require("../models/messageModel");
  require("../services/chat/push").setSenders({ fcm: async (m) => pushes.push(m) });
  const express = require("express");
  const app = express();
  app.use(express.json());
  app.use("/chats", require("../routes/chatsRouter"));
  server = http.createServer(app);
  require("../services/socketService").initSocket(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  clients.forEach((c) => c.s.close());
  const io_ = require("../services/socketService").getIO();
  if (io_) io_.close();
  if (server) await new Promise((r) => server.close(r));
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

let n = 0;
async function person(name) {
  n += 1;
  const u = await M.User.create({ name, email: `s${n}@test.local`, phone: `0300${1000000 + n}`, isVerified: true, fcmToken: `t${n}`, chatPushVersion: 2 });
  return { id: String(u._id), name };
}
async function signIn(p) {
  const s = await M.Session.create({ userId: p.id, refreshTokenHash: `hash-${p.id}-${Math.random()}`, expiresAt: new Date(Date.now() + 86400000) });
  return jwt.sign({ id: p.id, sid: String(s._id) }, process.env.JWT_SECRET, { expiresIn: 3600 });
}
/** One phone: a session, a socket and everything it receives. */
async function device(p, { online = true } = {}) {
  const token = await signIn(p);
  const d = { p, token, got: [], s: null };
  d.connect = async () => {
    d.s = io(base, { transports: ["websocket"], reconnection: false, forceNew: true, auth: { token } });
    d.s.onAny((event, payload) => d.got.push({ event, payload }));
    clients.push(d);
    await new Promise((ok, no) => { d.s.once("connect", ok); d.s.once("connect_error", no); });
  };
  d.of = (event) => d.got.filter((e) => e.event === event).map((e) => e.payload);
  d.api = async (method, path, body) => {
    const r = await fetch(`${base}/chats${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  d.send = (key, text) => d.api("POST", `/${key}/messages`, { clientId: `c-${Date.now()}-${Math.random().toString(36).slice(2)}`, text });
  if (online) await d.connect();
  return d;
}

test("messages, ticks, typing, on-screen reading, several devices, reconnecting and blocking over live sockets", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const [ayesha, bilal, eve] = [await person("Ayesha"), await person("Bilal"), await person("Eve")];
  const donor = await M.Donor.create({ userId: bilal.id, fullName: "Bilal", age: 30, gender: "male", bloodType: "O+", mobileNumber: "03112222222", province: "Punjab", district: "Lahore", isAvailable: true });
  const card = await M.DonationRequest.collection.insertOne({ seekerId: new mongoose.Types.ObjectId(ayesha.id), donorId: donor._id, engine: "v2", requestedBloodType: "O+", seekerName: "Ayesha", lc: { method: "simple", stage: "accepted", acceptedAt: new Date(), holdReasons: [], final: { status: null }, version: 1 }, createdAt: new Date(), updatedAt: new Date() });
  const key = `r_${card.insertedId}`;
  const seeker = await device(ayesha);
  const phone = await device(bilal);
  const tablet = await device(bilal);
  const spy = await device(eve);

  // Both devices of the donor get the message once; nobody else does
  const sent = await seeker.send(key, "Can you come today?");
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.ok(sent.body.message.deliveredAt);
  await until(() => phone.of("chat:message").length && tablet.of("chat:message").length, "message on both devices");
  await until(() => pushes.length === 1, "one notification");
  assert.deepEqual([phone.of("chat:message").length, tablet.of("chat:message").length, spy.got.filter((e) => e.event.startsWith("chat")).length], [1, 1, 0]);

  // Reading on one device clears the other and tells the sender
  await phone.api("POST", `/${key}/read`, {});
  await until(() => tablet.of("chat:state").some((p) => p.unread === 0), "badge cleared on the other device");
  await until(() => seeker.of("chat:receipt").some((p) => p.type === "read"), "read receipt");

  // On screen: read at once, no notification. Someone else can't watch.
  phone.s.emit("chat:view", { key, on: true });
  spy.s.emit("chat:view", { key, on: true });
  spy.s.emit("chat:typing", { key, typing: true });
  const socket = require("../services/socketService");
  await until(() => socket.isUserViewingChat(bilal.id, key), "viewing");
  assert.equal(await socket.isUserViewingChat(eve.id, key), false);
  pushes.length = 0;
  assert.ok((await seeker.send(key, "Seen at once")).body.message.readAt);
  await wait(80);
  assert.equal(pushes.length, 0);
  assert.equal(seeker.of("chat:typing").length, 0);
  phone.s.emit("chat:typing", { key, typing: true });
  await until(() => seeker.of("chat:typing").length === 1, "typing");
  // Leaving the screen
  phone.s.emit("chat:view", { key, on: false });
  await until(async () => !(await socket.isUserViewingChat(bilal.id, key)), "left the screen");
  assert.equal((await seeker.send(key, "Later")).body.message.readAt, null);

  // Offline, then back: the message waits and becomes delivered on reconnect
  phone.s.close();
  tablet.s.close();
  await until(async () => !(await socket.isUserConnectedAsync(bilal.id)), "offline");
  const waiting = (await seeker.send(key, "While you were away")).body.message;
  assert.equal(waiting.deliveredAt, null);
  seeker.got.length = 0;
  await phone.connect();
  await until(() => seeker.of("chat:receipt").some((p) => p.type === "delivered"), "delivered after reconnect");
  assert.equal((await phone.api("GET", `/${key}/messages`)).body.items.at(-1).text, "While you were away");

  // Blocking reaches every device at once and stops typing
  phone.got.length = 0;
  seeker.got.length = 0;
  await seeker.api("POST", `/${key}/block`, {});
  await until(() => phone.of("chat:context").length === 1, "the other person's screen updates");
  await wait(20);
  phone.s.emit("chat:typing", { key, typing: false });
  assert.equal((await phone.send(key, "Hello?")).status, 403);
  await wait(80);
  assert.equal(seeker.of("chat:message").length, 0);
});

test("a phone that loses its network with the chat on screen gets a notification for what it never saw", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const [sara, tariq] = [await person("Sara"), await person("Tariq")];
  const donor = await M.Donor.create({ userId: tariq.id, fullName: "Tariq", age: 30, gender: "male", bloodType: "O+", mobileNumber: "03112222223", province: "Punjab", district: "Lahore", isAvailable: true });
  const card = await M.DonationRequest.collection.insertOne({ seekerId: new mongoose.Types.ObjectId(sara.id), donorId: donor._id, engine: "v2", requestedBloodType: "O+", seekerName: "Sara", lc: { method: "simple", stage: "accepted", acceptedAt: new Date(), holdReasons: [], final: { status: null }, version: 1 }, createdAt: new Date(), updatedAt: new Date() });
  const key = `r_${card.insertedId}`;
  const seeker = await device(sara);
  const phone = await device(tariq);
  const socket = require("../services/socketService");
  phone.s.emit("chat:view", { key, on: true });
  await until(() => socket.isUserViewingChat(tariq.id, key), "viewing");
  await seeker.send(key, "Seen");
  await until(() => phone.of("chat:message").length === 1, "received");
  await phone.api("POST", `/${key}/read`, {});
  await wait(20);
  pushes.length = 0;
  // The server has not noticed yet: these count as read and nothing is sent
  for (const text of ["Lost 1", "Lost 2"]) assert.ok((await seeker.send(key, text)).body.message.readAt);
  assert.equal(pushes.length, 0);
  phone.s.io.engine.transport.ws.terminate();
  await until(() => pushes.some((m) => m.data.type === "chat_v2"), "notification");
  const { data } = pushes.find((m) => m.data.type === "chat_v2");
  assert.deepEqual([data.key, data.unread, JSON.parse(data.lines).map((l) => l.t)], [key, "2", ["Lost 1", "Lost 2"]]);
  assert.equal((await M.Message.find({ requestId: card.insertedId, isRead: true }).lean()).length, 1);
  // Leaving normally changes nothing
  const back = await device(tariq);
  back.s.emit("chat:view", { key, on: true });
  await until(() => socket.isUserViewingChat(tariq.id, key), "viewing again");
  pushes.length = 0;
  await seeker.send(key, "Seen too");
  back.s.disconnect();
  await wait(100);
  assert.equal(pushes.filter((m) => m.data.type === "chat_v2").length, 0);
});
