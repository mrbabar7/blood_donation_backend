// End-to-end test of the real-time security fix (P-1): a real Socket.IO server
// (services/socketService.js) and real Socket.IO clients, with the real session
// service (utils/sessionService.js) and the real call authorization
// (services/callAuthService.js). Only the database models and push services
// are in-memory fakes, so it runs without MongoDB, Redis or Firebase.
//
// Uses the `socket.io-client` dev dependency (installed by `npm install`). If it is
// missing the suite fails instead of skipping, so a green run always means it ran.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const Module = require("node:module");

let ioClient = null;
try {
  ioClient = require("socket.io-client").io;
} catch (_) {}

process.env.JWT_SECRET = process.env.JWT_SECRET || "socket-security-test-secret";
process.env.PRESENCE_OFFLINE_GRACE_MS = "10";
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const root = path.join(__dirname, "..");
const abs = (p) => path.join(root, p);

// ---- in-memory data ------------------------------------------------------------
const oid = () => new mongoose.Types.ObjectId().toString();
const users = new Map();
const sessions = new Map();
const requests = new Map();
const donors = new Map();
const blocks = [];
const messageQueries = [];

const thenable = (getValue) => {
  const q = {
    select: () => q,
    limit: () => q,
    sort: () => q,
    lean: () => Promise.resolve(getValue()),
    populate: () => q,
    then: (res, rej) => Promise.resolve(getValue()).then(res, rej),
  };
  return q;
};

const User = {
  findById: (id) => thenable(() => users.get(String(id)) || null),
  updateOne: async () => ({}),
  find: () => thenable(() => []),
};
const Session = {
  findById: (id) => thenable(() => sessions.get(String(id)) || null),
  updateOne: async (filter, update) => {
    const s = sessions.get(String(filter._id));
    if (s && !s.revokedAt) Object.assign(s, update.$set);
  },
  updateMany: async (filter, update) => {
    for (const s of sessions.values()) {
      if (String(s.userId) !== String(filter.userId) || s.revokedAt) continue;
      if (filter._id && filter._id.$ne && String(s._id) === String(filter._id.$ne)) continue;
      Object.assign(s, update.$set);
    }
  },
  deleteMany: async () => ({}),
};
const DonationRequest = { findById: (id) => thenable(() => requests.get(String(id)) || null) };
const Donor = {
  findById: (id) => thenable(() => donors.get(String(id)) || null),
  updateOne: async () => ({}),
};
const Message = {
  find: (filter) => {
    messageQueries.push(filter);
    return thenable(() => []);
  },
  updateMany: async () => ({}),
};
const Block = {
  exists: async (q) =>
    blocks.some((b) =>
      q.$or.some((c) => String(c.blockerId) === b.blockerId && String(c.blockedId) === b.blockedId),
    ),
  find: () => thenable(() => []),
};
const Admin = { findById: (id) => thenable(() => (String(id) === ADMIN_ID ? { _id: ADMIN_ID, name: "Staff", status: "active", role: "support" } : null)) };
const AdminSession = { findById: () => thenable(() => null) };

const stubs = {
  [abs("models/userMode.js")]: User,
  [abs("models/sessionModel.js")]: Session,
  [abs("models/formModel.js")]: { DonationRequest, Donor },
  [abs("models/messageModel.js")]: Message,
  [abs("models/conversationModel.js")]: { find: () => ({ limit: () => ({ lean: async () => [] }) }) },
  [abs("models/blockModel.js")]: Block,
  [abs("models/adminModel.js")]: Admin,
  [abs("models/adminSessionModel.js")]: AdminSession,
  [abs("config/firebaseAdmin.js")]: { messaging: null },
  [abs("config/redis.js")]: { createPubSub: () => null },
  [abs("config/adminPermissions.js")]: { permissionsFor: () => [], ensureRolesFresh: async () => {} },
  [abs("services/supportCallService.js")]: { startSweeper() {}, register() {}, agentJoined: async () => ({}) },
  [abs("services/callStateService.js")]: {
    findRingingForCallee: async () => null,
    supersedeRinging: async () => [],
    createRingingCall: async () => null,
    findLatestForPair: async () => null,
  },
  [abs("services/callPushService.js")]: { sendIncomingCallPush: async () => ({}) },
  [abs("services/callLifecycleService.js")]: { scheduleExpiry() {} },
  [abs("services/apnsVoipService.js")]: { isConfigured: () => false },
};
const origLoad = Module._load;
Module._load = function (request, parent, ...rest) {
  if (parent && request.startsWith(".")) {
    const resolved = path.resolve(path.dirname(parent.filename), request);
    const hit = stubs[resolved] || stubs[resolved + ".js"];
    if (hit) return hit;
  }
  return origLoad.call(this, request, parent, ...rest);
};

const ADMIN_ID = oid();
const socketService = require("../services/socketService");
const sessionService = require("../utils/sessionService");

// ---- fixtures ------------------------------------------------------------------
function makeUser(name, extra = {}) {
  const u = { _id: oid(), name, isBanned: false, token: null, ...extra };
  users.set(u._id, u);
  return u;
}
function login(user, { expiresIn = 3600 } = {}) {
  const sid = oid();
  sessions.set(sid, { _id: sid, userId: user._id, revokedAt: null, expiresAt: new Date(Date.now() + 86400000) });
  const token = jwt.sign({ id: user._id, sid }, process.env.JWT_SECRET, { expiresIn });
  return { sid, token };
}
function makeRequest(seeker, donorUser, status = "accepted") {
  const donorId = oid();
  donors.set(donorId, { _id: donorId, userId: donorUser._id });
  const rid = oid();
  const lc = { stage: status === "pending" ? "pending" : "accepted", acceptedAt: status === "pending" ? null : new Date(), holdReasons: [], final: { status: status === "completed" ? "completed_seeker_confirmed" : null } };
  requests.set(rid, { _id: rid, seekerId: seeker._id, donorId, engine: "v2", lc });
  return rid;
}

let server;
let url;
const clients = [];
function connect(auth, extraOpts = {}) {
  const c = ioClient(url, { transports: ["websocket"], reconnection: false, forceNew: true, auth, ...extraOpts });
  clients.push(c);
  return c;
}
const connected = (c) =>
  new Promise((resolve, reject) => {
    c.once("connect", () => resolve(c));
    c.once("connect_error", (err) => reject(err));
  });
const rejected = (c) =>
  new Promise((resolve, reject) => {
    c.once("connect", () => reject(new Error("connection was accepted")));
    c.once("connect_error", (err) => resolve(err));
  });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Collects every event a client receives.
const record = (c) => {
  const got = [];
  c.onAny((event, payload) => got.push({ event, payload }));
  return got;
};

if (!ioClient) throw new Error("socket.io-client is missing: run npm install (it is a devDependency)");
const skip = false;

test.before(async () => {
  if (skip) return;
  server = http.createServer();
  socketService.initSocket(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  clients.forEach((c) => c.close());
  const io = socketService.getIO();
  if (io) io.close();
  if (server) await new Promise((r) => server.close(r));
});

test("unauthenticated connection is rejected with AUTH_REQUIRED", { skip }, async () => {
  const err = await rejected(connect(undefined));
  assert.equal(err.data.code, "AUTH_REQUIRED");
  assert.match(err.data.message, /update the app/i);
});

test("a user id alone (old app behaviour) does not connect", { skip }, async () => {
  const victim = makeUser("Victim");
  const err = await rejected(connect({ userId: victim._id }));
  assert.equal(err.data.code, "AUTH_REQUIRED");
});

test("forged, expired, revoked and suspended credentials are rejected", { skip }, async () => {
  const u = makeUser("U");
  const forged = jwt.sign({ id: u._id, sid: oid() }, "not-the-secret", { expiresIn: 3600 });
  assert.equal((await rejected(connect({ token: forged }))).data.code, "TOKEN_INVALID");

  const expired = jwt.sign({ id: u._id, sid: login(u).sid }, process.env.JWT_SECRET, { expiresIn: -10 });
  assert.equal((await rejected(connect({ token: expired }))).data.code, "TOKEN_EXPIRED");

  const s = login(u);
  await sessionService.revokeSession(s.sid, "logout");
  assert.equal((await rejected(connect({ token: s.token }))).data.code, "SESSION_REVOKED");

  const banned = makeUser("Banned", { isBanned: true });
  assert.equal((await rejected(connect({ token: login(banned).token }))).data.code, "ACCOUNT_SUSPENDED");
});

test("the token is not accepted from the query string", { skip }, async () => {
  const u = makeUser("Q");
  const err = await rejected(connect(undefined, { query: { token: login(u).token } }));
  assert.equal(err.data.code, "AUTH_REQUIRED");
});

test("User A never receives User B's private events, even when claiming B's id", { skip }, async () => {
  const a = makeUser("Alice");
  const b = makeUser("Bob");
  // A also puts B's id into the handshake: it must be ignored.
  const ca = await connected(connect({ token: login(a).token, userId: b._id }));
  const cb = await connected(connect({ token: login(b).token }));
  const gotA = record(ca);
  const gotB = record(cb);
  ca.emit("join_room", b._id);
  ca.emit("register_user", b._id);
  await wait(100);

  socketService.emitToUser(b._id, "chat_message", { text: "private to Bob" });
  socketService.emitToUser(b._id, "new_notification_received", { title: "Bob only" });
  socketService.emitToUser(b._id, "call:invite", { requestId: "x" });
  await wait(100);

  assert.equal(gotA.filter((e) => ["chat_message", "new_notification_received", "call:invite"].includes(e.event)).length, 0);
  assert.deepEqual(
    gotB.filter((e) => ["chat_message", "new_notification_received", "call:invite"].includes(e.event)).map((e) => e.event),
    ["chat_message", "new_notification_received", "call:invite"],
  );
  // And A still receives its own events.
  socketService.emitToUser(a._id, "chat_message", { text: "for Alice" });
  await wait(50);
  assert.equal(gotA.filter((e) => e.event === "chat_message").length, 1);
});

test("join_chat is refused for a conversation the user is not part of, or across a Block", { skip }, async () => {
  const seeker = makeUser("Seeker");
  const donor = makeUser("Donor");
  const outsider = makeUser("Outsider");
  const rid = makeRequest(seeker, donor, "accepted");
  const pendingRid = makeRequest(seeker, donor, "pending");

  const co = await connected(connect({ token: login(outsider).token }));
  co.emit("join_chat", rid);
  const cs = await connected(connect({ token: login(seeker).token }));
  cs.emit("join_chat", rid);
  cs.emit("join_chat", pendingRid);
  await wait(150);
  assert.equal(socketService.isUserInChatRoom(outsider._id, rid), false);
  assert.equal(socketService.isUserInChatRoom(seeker._id, rid), true);
  assert.equal(socketService.isUserInChatRoom(seeker._id, pendingRid), false, "pending: chat not open");

  // Completed requests stay readable (read-only), so the room can be joined.
  const doneRid = makeRequest(seeker, donor, "completed");
  cs.emit("join_chat", doneRid);
  await wait(100);
  assert.equal(socketService.isUserInChatRoom(seeker._id, doneRid), true);

  const blockedRid = makeRequest(seeker, donor, "accepted");
  blocks.push({ blockerId: donor._id, blockedId: seeker._id });
  cs.emit("join_chat", blockedRid);
  await wait(100);
  assert.equal(socketService.isUserInChatRoom(seeker._id, blockedRid), false);
  blocks.length = 0;
});

test("message_read only ever touches the verified user's messages", { skip }, async () => {
  const a = makeUser("Reader");
  const b = makeUser("Other");
  const ca = await connected(connect({ token: login(a).token }));
  messageQueries.length = 0;
  ca.emit("message_read", { requestId: oid(), readerId: b._id, receiverId: b._id });
  await wait(100);
  const readQuery = messageQueries.find((q) => "isRead" in q);
  assert.ok(readQuery);
  assert.equal(String(readQuery.receiverId), a._id);
});

test("call invitations follow the same authorization rules", { skip }, async () => {
  const seeker = makeUser("Caller Seeker");
  const donor = makeUser("Callee Donor");
  const stranger = makeUser("Stranger");
  const rid = makeRequest(seeker, donor, "accepted");

  const cStranger = await connected(connect({ token: login(stranger).token }));
  const cDonor = await connected(connect({ token: login(donor).token }));
  const gotDonor = record(cDonor);
  const gotStranger = record(cStranger);

  // Stranger tries to ring the donor about a request they are not part of.
  cStranger.emit("call:invite", { toUserId: donor._id, requestId: rid, fromName: "Support Team" });
  await wait(150);
  assert.equal(gotDonor.filter((e) => e.event === "call:invite").length, 0);
  assert.equal(gotStranger.filter((e) => e.event === "call:end").length, 1, "caller is told the call ended");

  // The real seeker can ring; the name shown comes from the database, not the client.
  const cSeeker = await connected(connect({ token: login(seeker).token }));
  cSeeker.emit("call:invite", { toUserId: donor._id, requestId: rid, fromName: "Bank Manager" });
  await wait(150);
  const invites = gotDonor.filter((e) => e.event === "call:invite");
  assert.equal(invites.length, 1);
  assert.equal(invites[0].payload.fromName, "Caller Seeker");
  assert.equal(invites[0].payload.fromUserId, seeker._id);

  // Completed request: chat is read-only, so no new calls.
  const doneRid = makeRequest(seeker, donor, "completed");
  cSeeker.emit("call:invite", { toUserId: donor._id, requestId: doneRid });
  // Blocked pair: no calls.
  const rid2 = makeRequest(seeker, donor, "accepted");
  blocks.push({ blockerId: donor._id, blockedId: seeker._id });
  cSeeker.emit("call:invite", { toUserId: donor._id, requestId: rid2 });
  await wait(150);
  blocks.length = 0;
  assert.equal(gotDonor.filter((e) => e.event === "call:invite").length, 1);

  // Signalling to a non-participant is dropped.
  cStranger.emit("call:offer", { toUserId: donor._id, requestId: rid, sdp: "x" });
  await wait(100);
  assert.equal(gotDonor.filter((e) => e.event === "call:offer").length, 0);
});

test("typing is only relayed between the two participants of the named request", { skip }, async () => {
  const seeker = makeUser("T Seeker");
  const donor = makeUser("T Donor");
  const stranger = makeUser("T Stranger");
  const rid = makeRequest(seeker, donor, "accepted");
  const cDonor = await connected(connect({ token: login(donor).token }));
  const got = record(cDonor);
  const cStranger = await connected(connect({ token: login(stranger).token }));
  cStranger.emit("typing", { toUserId: donor._id, requestId: rid });
  cStranger.emit("typing", { toUserId: donor._id });
  const cSeeker = await connected(connect({ token: login(seeker).token }));
  cSeeker.emit("typing", { toUserId: donor._id, requestId: rid });
  await wait(150);
  const typing = got.filter((e) => e.event === "user_typing");
  assert.equal(typing.length, 1);
  assert.equal(typing[0].payload.fromUserId, seeker._id);
});

test("logout disconnects that session's sockets; other sessions stay", { skip }, async () => {
  const u = makeUser("Two Devices");
  const phone = login(u);
  const tablet = login(u);
  const cPhone = await connected(connect({ token: phone.token }));
  const cTablet = await connected(connect({ token: tablet.token }));
  const phoneDown = new Promise((r) => cPhone.once("disconnect", r));
  await sessionService.revokeSession(phone.sid, "logout");
  await phoneDown;
  await wait(50);
  assert.equal(cPhone.connected, false);
  assert.equal(cTablet.connected, true);
  // The revoked token cannot reconnect.
  assert.equal((await rejected(connect({ token: phone.token }))).data.code, "SESSION_REVOKED");
});

test("ban / sign-out-everywhere disconnects every socket of the user", { skip }, async () => {
  const u = makeUser("Banned Later");
  const c1 = await connected(connect({ token: login(u).token }));
  const c2 = await connected(connect({ token: login(u).token }));
  const down = Promise.all([new Promise((r) => c1.once("disconnect", r)), new Promise((r) => c2.once("disconnect", r))]);
  await sessionService.revokeAllForUser(u._id, "admin_ban");
  await down;
  assert.equal(c1.connected || c2.connected, false);
});

test("password change keeps the current session and disconnects the others", { skip }, async () => {
  const u = makeUser("Pw Change");
  const current = login(u);
  const other = login(u);
  const cCurrent = await connected(connect({ token: current.token }));
  const cOther = await connected(connect({ token: other.token }));
  const down = new Promise((r) => cOther.once("disconnect", r));
  await sessionService.revokeAllForUser(u._id, "password_changed", current.sid, { clearLegacy: false });
  await down;
  await wait(50);
  assert.equal(cCurrent.connected, true);
});

test("a socket is disconnected when its access token expires", { skip }, async () => {
  const u = makeUser("Short Token");
  const { token } = login(u, { expiresIn: 1 });
  const c = await connected(connect({ token }));
  const got = record(c);
  await new Promise((r) => c.once("disconnect", r));
  assert.ok(got.some((e) => e.event === "session_expired"));
});

test("admin rooms need an admin credential in the handshake", { skip }, async () => {
  const adminToken = jwt.sign({ isAdmin: true, adminId: ADMIN_ID }, process.env.JWT_SECRET, { expiresIn: 3600 });
  // A user socket replaying an admin token in admin_join is ignored.
  const u = makeUser("Wannabe Admin");
  const cu = await connected(connect({ token: login(u).token }));
  const gotU = record(cu);
  cu.emit("admin_join", adminToken);
  await wait(100);
  assert.equal(gotU.filter((e) => e.event === "admin_joined").length, 0);

  const ca = await connected(connect({ adminToken }));
  const joined = new Promise((r) => ca.once("admin_joined", r));
  ca.emit("admin_join", adminToken);
  const info = await joined;
  assert.equal(info.adminId, ADMIN_ID);

  const bad = jwt.sign({ isAdmin: true, adminId: oid() }, process.env.JWT_SECRET, { expiresIn: 3600 });
  assert.equal((await rejected(connect({ adminToken: bad }))).data.code, "ADMIN_INVALID");
});
