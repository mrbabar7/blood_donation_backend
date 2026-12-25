// Chat history retention and read-only final chats (data-integrity fix P-2).
// Runs the real chatController against in-memory fakes: no database needed.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const root = path.join(__dirname, "..");
const abs = (p) => path.join(root, p);
const hex = (n) => n.toString(16).padStart(24, "0");

// ---- fakes -----------------------------------------------------------------------
const calls = { messageDelete: 0, imageDelete: 0, chatDeletionUpserts: [], emits: [] };
const SEEKER = hex(1);
const DONOR_USER = hex(2);
const DONOR_DOC = hex(3);
const requests = new Map();
const messages = new Map();

const q = (v) => {
  const o = {
    populate: () => o,
    select: () => o,
    sort: () => o,
    limit: () => o,
    lean: () => Promise.resolve(typeof v === "function" ? v() : v),
    then: (a, b) => Promise.resolve(typeof v === "function" ? v() : v).then(a, b),
  };
  return o;
};
const populatedRequest = (id) => {
  const r = requests.get(String(id));
  if (!r) return null;
  return {
    ...r,
    donorId: { _id: DONOR_DOC, fullName: "Donor", userId: { _id: DONOR_USER, name: "Donor" } },
    seekerId: { _id: SEEKER, name: "Seeker" },
  };
};
const DonationRequest = {
  findById: (id) => q(() => populatedRequest(id)),
  find: (filter) =>
    q(() =>
      [...requests.values()]
        .filter((r) => (filter.status?.$in || []).includes(r.status))
        .map((r) => populatedRequest(r._id)),
    ),
};
const Donor = { findOne: () => q({ _id: DONOR_DOC }) };
class FakeMessage {
  constructor(d) {
    Object.assign(this, d);
  }
  async save() {
    messages.set(String(this._id), this);
    return this;
  }
  toObject() {
    return { ...this };
  }
}
FakeMessage.findOne = (f) => q(() => messages.get(String(f._id)) || null);
FakeMessage.find = () => q([]);
FakeMessage.deleteOne = async () => {
  calls.messageDelete++;
};
FakeMessage.deleteMany = async () => {
  calls.messageDelete++;
  return { deletedCount: 0 };
};
FakeMessage.countDocuments = async () => 0;
FakeMessage.updateMany = async () => ({});
const ChatDeletion = {
  findOne: () => q(null),
  findOneAndUpdate: async (filter) => {
    calls.chatDeletionUpserts.push(filter);
  },
  deleteMany: async () => {
    calls.messageDelete++;
  },
};

const stubs = {
  [abs("models/messageModel.js")]: FakeMessage,
  [abs("models/chatDeletionModel.js")]: ChatDeletion,
  [abs("models/formModel.js")]: { DonationRequest, Donor },
  [abs("models/userMode.js")]: { findById: () => q({ isOnline: false }) },
  [abs("models/blockModel.js")]: { exists: async () => false },
  [abs("services/socketService.js")]: {
    emitToUser: (...a) => calls.emits.push(a),
    emitToRoom: () => {},
    isUserConnected: () => false,
    isUserConnectedAsync: async () => false,
    isUserInChatRoomAsync: async () => false,
    markMessagesRead: async () => [],
  },
  [abs("services/chatPushService.js")]: { sendChatPush: async () => {} },
  [abs("services/chatModerationService.js")]: { scanAndFlag: async () => {} },
  [abs("utils/imageUpload.js")]: {
    isDataUri: () => false,
    saveBase64Image: async () => "",
    deleteStoredImage: async () => {
      calls.imageDelete++;
    },
    ImageUploadError: class extends Error {},
  },
  [abs("controllers/notificationController.js")]: { createNotification: async () => {} },
};
const origLoad = Module._load;
Module._load = function (request, parent, ...rest) {
  if (stubs[request]) return stubs[request];
  if (parent && request.startsWith(".")) {
    const resolved = path.resolve(path.dirname(parent.filename), request);
    const hit = stubs[resolved] || stubs[resolved + ".js"];
    if (hit) return hit;
  }
  return origLoad.call(this, request, parent, ...rest);
};

const chat = require("../controllers/chatController");

const res = () => {
  const r = { statusCode: 200, body: null };
  r.status = (c) => ((r.statusCode = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};
const reqAs = (userId, params = {}, body = {}, query = {}) => ({ user: { _id: userId }, params, body, query });
// An open card for "open"; any other status is a request made before the Request Lifecycle.
const addRequest = (n, status) => {
  const card = status === "open" ? { engine: "v2", status: "lifecycle_v2", lc: { stage: "arrangement_confirmed", acceptedAt: new Date(), holdReasons: [], final: { status: null } } } : { status };
  const r = { _id: hex(100 + n), seekerId: SEEKER, donorId: DONOR_DOC, ...card, updatedAt: new Date(Date.now() - n * 1000) };
  requests.set(r._id, r);
  return r._id;
};

test("no hard-delete of chat messages remains anywhere in the server code", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", "tests", ".git"].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith(".js") && /Message\.(deleteMany|deleteOne|findByIdAndDelete|findOneAndDelete)\(/.test(fs.readFileSync(p, "utf8")))
        offenders.push(path.relative(root, p));
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});

test("sending to a completed request is refused with CHAT_READ_ONLY; reading still works", async () => {
  const rid = addRequest(1, "completed");
  const r1 = res();
  await chat.sendMessage(reqAs(SEEKER, { requestId: rid }, { text: "hello" }), r1);
  assert.equal(r1.statusCode, 403);
  assert.equal(r1.body.code, "CHAT_READ_ONLY");

  const r2 = res();
  await chat.getMessages(reqAs(DONOR_USER, { requestId: rid }), r2);
  assert.equal(r2.statusCode, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.readOnly, true);

  const r3 = res();
  await chat.reactToMessage(reqAs(SEEKER, { requestId: rid, messageId: hex(50) }, { emoji: "\u{1F44D}" }), r3);
  assert.equal(r3.body.code, "CHAT_READ_ONLY");
  requests.delete(rid);
});

test("pending requests stay closed (unchanged rule)", async () => {
  const rid = addRequest(2, "pending");
  const r = res();
  await chat.getMessages(reqAs(SEEKER, { requestId: rid }), r);
  assert.equal(r.statusCode, 403);
  assert.notEqual(r.body.code, "CHAT_READ_ONLY");
  requests.delete(rid);
});

test("merged view: new messages target the active request, not a finished one", async () => {
  const active = addRequest(5, "open"); // older update
  const done = addRequest(3, "completed"); // newer update
  const r = res();
  await chat.getUserMessages(reqAs(SEEKER, { otherUserId: DONOR_USER }, {}, { limit: "10" }), r);
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(String(r.body.activeRequestId), active);
  assert.equal(r.body.readOnly, false);
  requests.delete(active);
  const r2 = res();
  await chat.getUserMessages(reqAs(SEEKER, { otherUserId: DONOR_USER }, {}, { limit: "10" }), r2);
  assert.equal(String(r2.body.activeRequestId), done);
  assert.equal(r2.body.readOnly, true);
  requests.delete(done);
});

test("D3: 'delete chat for everyone' only hides it for the requester", async () => {
  const rid = addRequest(4, "accepted");
  calls.messageDelete = 0;
  calls.chatDeletionUpserts.length = 0;
  calls.emits.length = 0;
  const r = res();
  await chat.deleteConversation(reqAs(SEEKER, { otherUserId: DONOR_USER }, { forEveryone: true }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.hiddenForMeOnly, true);
  assert.equal(calls.messageDelete, 0);
  assert.deepEqual(calls.chatDeletionUpserts, [{ userId: SEEKER, otherUserId: DONOR_USER }]);
  assert.equal(calls.emits.filter((e) => e[1] === "chat_deleted").length, 0, "the other side is not told to wipe");
  requests.delete(rid);
});

test("D4: deleting an image for everyone keeps the message and the stored image", async () => {
  const rid = addRequest(6, "accepted");
  const mid = hex(77);
  const m = new FakeMessage({
    _id: mid,
    requestId: rid,
    senderId: SEEKER,
    receiverId: DONOR_USER,
    image: { url: "https://res.cloudinary.com/x/chat/1.jpg" },
    text: "",
    deletedFor: [],
    createdAt: new Date(),
  });
  messages.set(mid, m);
  calls.messageDelete = 0;
  calls.imageDelete = 0;
  const r = res();
  await chat.deleteMessage(reqAs(SEEKER, { requestId: rid, messageId: mid }, { forEveryone: true }), r);
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(calls.messageDelete, 0);
  assert.equal(calls.imageDelete, 0);
  const kept = messages.get(mid);
  assert.equal(kept.deletedForEveryone, true);
  assert.equal(kept.image.url, "https://res.cloudinary.com/x/chat/1.jpg");
  requests.delete(rid);
});
