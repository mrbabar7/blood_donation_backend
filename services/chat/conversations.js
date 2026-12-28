// Service conversations: a person and a verified organization talking about one
// blood bank request, ambulance trip or hospital request (see contexts.js).
//
// Rules, all enforced here on every call:
// - The person is the context's requester. Staff need the context's own permission at
//   the context's branch (blood requests, dispatch or intake), checked against their
//   current membership, so leaving, a role change or a branch change takes effect at
//   once. An ambulance trip's assigned driver can also take part.
// - Reading needs the "view" permission; writing needs the "manage" permission.
// - Writing is possible while the context is open and for 48 hours after it ends; a
//   suspended organization, a conversation closed by the platform team, a block between
//   the person and the organization (or a personal block between the person and that
//   staff member), or a chat mute stops writing.
// - Sends are idempotent by clientId; a withdrawn message keeps a tombstone; images are
//   private and served only through an access check. Edit, reply, reactions and the rest
//   are shared with donor and seeker chat (hub.js).
// - Notifications never carry message text (these chats can be about health).
const mongoose = require("mongoose");
const Conversation = require("../../models/conversationModel");
const Message = require("../../models/conversationMessageModel");
const OrgBlock = require("../../models/organizationBlockModel");
const Report = require("../../models/conversationReportModel");
const Membership = require("../../models/organizationMembershipModel");
const contexts = require("./contexts");
const { isOld, ids: oldIds } = require("../bloodBank/oldRecords");
const live = require("./live");
const members = require("../organizations/members");
const { ApplicationError } = require("../organizations/applications");
const { DELETED_NAME, missingUsers } = require("../../utils/deletedAccount");

const LIMITS = Object.freeze({
  textMax: 2000,
  pageMax: 50,
  perMinute: 20,
  imageMaxBytes: 5 * 1024 * 1024,
  activeSeconds: 45,
  renotifyMinutes: 10,
});
const IMAGE_TYPES = {
  "image/jpeg": { ext: "jpg", sig: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/png": { ext: "png", sig: (b) => b.length > 8 && b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  "image/webp": { ext: "webp", sig: (b) => b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP" },
};

const isId = (x) => mongoose.isValidObjectId(x);
const same = (a, b) => a != null && b != null && String(a) === String(b);
const notFound = () => new ApplicationError(404, "NOT_FOUND", "Conversation not found.");
const orgName = (org) => (org ? org.tradingName || org.legalName : "");

// ---- hooks (tests replace them) ---------------------------------------------------------

let emitter = (userId, event, payload) => {
  try {
    require("../socketService").emitToUser(String(userId), event, payload);
  } catch (_) { /* socket server not running (tests, scripts) */ }
};
let notifier = (n) => require("../../controllers/notificationController").createNotification(n).catch(() => {});
let storage = () => require("../organizations/documentStorage").getDocumentStorage();
function setHooks({ emit, notify, storage: s } = {}) {
  if (emit) emitter = emit;
  if (notify) notifier = notify;
  if (s) storage = () => s;
}

// ---- access -------------------------------------------------------------------------------

async function personalBlock(a, b) {
  const { isBlockedBetween } = require("../../utils/blocks");
  return isBlockedBetween(a, b);
}

/**
 * Who `user` is in this context and what they may do. `as` ("user" | "org") picks the
 * side when someone is both the requester and a member of the organization.
 * Throws 404 when they have no access at all (conversations can't be probed).
 */
async function accessFor(user, ctx, { as = null, now = Date.now() } = {}) {
  const userId = user._id;
  const isRequester = same(ctx.userId, userId);
  let side = null;
  let membership = null;
  let canWriteRole = false;
  if (isRequester && as !== "org") {
    side = "user";
    canWriteRole = true;
  } else {
    membership = await Membership.findOne({ userId, organizationId: ctx.organizationId, status: "active" }).lean();
    if (membership && members.coversBranch(membership, ctx.branchId)) {
      const type = ctx.orgType;
      const at = { branchId: ctx.branchId, type };
      if (members.can(membership, ctx.readPerm, at)) {
        side = "org";
        canWriteRole = members.can(membership, ctx.writePerm, at);
      } else if (ctx.kind === "ambulance_trip" && same(ctx.driverUserId, userId) && members.roleCan(membership.role, "trips.drive", type)) {
        side = "org";
        canWriteRole = true;
      }
    }
    if (!side && isRequester) {
      side = "user";
      canWriteRole = true;
    }
  }
  if (!side) throw notFound();
  if (side === "org" && (await personalBlock(ctx.userId, userId))) {
    // A person who blocked this staff member (or was blocked by them) is not served by them.
    throw new ApplicationError(403, "BLOCKED", "You and this person have blocked each other. Someone else in your team can answer.");
  }
  let writeBlock = null;
  if (side === "org" && (await missingUsers([ctx.userId])).size) writeBlock = "ACCOUNT_DELETED";
  else if (!canWriteRole) writeBlock = "VIEW_ONLY";
  else if (ctx.org.status === "suspended") writeBlock = "ORGANIZATION_SUSPENDED";
  else if (!contexts.inWritableWindow(ctx, now)) writeBlock = "CLOSED";
  else if (await OrgBlock.exists({ userId: ctx.userId, organizationId: ctx.organizationId })) writeBlock = "BLOCKED";
  else if (user.chatMutedUntil && new Date(user.chatMutedUntil).getTime() > now) writeBlock = "CHAT_MUTED";
  return { side, membership, role: side === "user" ? "requester" : membership ? members.roleAt(membership, ctx.branchId) : "", canWrite: !writeBlock, writeBlock };
}

async function conversationFor(user, id, opts = {}) {
  if (!isId(id)) throw notFound();
  const conv = await Conversation.findById(id).lean();
  if (!conv) throw notFound();
  const ctx = await contexts.loadContext(conv.kind, conv.refId);
  if (!ctx) throw notFound();
  const acc = await accessFor(user, ctx, opts);
  if (conv.closedByAdmin && acc.canWrite) {
    acc.canWrite = false;
    acc.writeBlock = "CLOSED_BY_PLATFORM";
  }
  return { conv, ctx, acc };
}

// ---- views -------------------------------------------------------------------------------

const WRITE_BLOCK_TEXT = {
  ACCOUNT_DELETED: "This user has deleted their account. You can still view your previous conversation, but you can no longer message or call this user.",
  VIEW_ONLY: "Your role can read this conversation but not reply.",
  ORGANIZATION_SUSPENDED: "This organization is suspended, so messages are paused.",
  CLOSED: "This conversation is closed. It stays here to read.",
  BLOCKED: "Messages are blocked between this person and the organization.",
  CHAT_MUTED: "Your chat access is paused for now.",
  CLOSED_BY_PLATFORM: "The platform team closed this conversation.",
};

function messageView(m, conv) {
  const withdrawn = !!m.withdrawnAt;
  return {
    id: String(m._id),
    conversationId: String(m.conversationId),
    clientId: m.clientId,
    side: m.side,
    senderId: String(m.senderId),
    senderName: m.senderName,
    senderRole: m.senderRole,
    branchName: m.branchName,
    type: withdrawn ? "withdrawn" : m.type,
    text: withdrawn ? "" : m.text,
    image: !withdrawn && m.image ? { width: m.image.width || null, height: m.image.height || null, path: `/conversations/${conv._id || m.conversationId}/messages/${m._id}/image` } : null,
    location: !withdrawn && m.location ? m.location : null,
    createdAt: m.createdAt,
    deliveredAt: m.deliveredAt,
    readAt: m.readAt,
    withdrawn,
  };
}

async function requesterName(userId) {
  const User = require("../../models/userMode");
  const u = await User.findById(userId).select("name").lean();
  return u ? u.name || "" : DELETED_NAME;
}

async function conversationView(conv, ctx, acc, { blockedByMe = null } = {}) {
  const side = acc.side;
  return {
    id: String(conv._id),
    kind: conv.kind,
    side,
    role: acc.role,
    organization: {
      id: String(ctx.organizationId),
      name: orgName(ctx.org),
      type: ctx.orgType,
      verified: ctx.org.status === "verified" && !(await isOld(ctx.organizationId)),
      suspended: ctx.org.status === "suspended",
    },
    branch: { id: String(ctx.branchId), name: ctx.branch.name, city: (ctx.branch.address && ctx.branch.address.city) || "", phone: ctx.branch.phone || "" },
    requester: side === "org" ? { name: await requesterName(ctx.userId) } : null,
    context: {
      kind: ctx.kind,
      id: String(ctx.refId),
      status: ctx.status,
      open: ctx.open,
      endedAt: ctx.endedAt,
      title: ctx.title,
      summary: ctx.summary,
      path: side === "user" ? ctx.userPath : ctx.staffPath(String(ctx.organizationId)),
      history: ctx.history,
    },
    unread: side === "user" ? conv.userUnread : conv.orgUnread,
    otherReadAt: side === "user" ? conv.orgReadAt : conv.userReadAt,
    otherReadByName: side === "user" ? conv.orgReadByName : "",
    lastMessageAt: conv.lastMessageAt,
    lastMessage: conv.lastMessage,
    canWrite: acc.canWrite,
    writeBlock: acc.writeBlock,
    writeBlockText: acc.writeBlock ? WRITE_BLOCK_TEXT[acc.writeBlock] || "" : "",
    canShareLocation: acc.canWrite && (ctx.kind === "ambulance_trip" || side === "org"),
    branchLocation: side === "org" && ctx.branch.location && Array.isArray(ctx.branch.location.coordinates)
      ? { longitude: ctx.branch.location.coordinates[0], latitude: ctx.branch.location.coordinates[1] }
      : null,
    blockedByMe: side === "user" ? !!blockedByMe : null,
    closedByPlatform: !!conv.closedByAdmin,
  };
}

// ---- open / get --------------------------------------------------------------------------

/** The conversation for a context, created on first use. Either side can open it. */
async function open(user, { kind, refId, as = null, now = Date.now() } = {}) {
  if (!contexts.KINDS.includes(kind)) throw new ApplicationError(400, "BAD_KIND", "Unknown conversation type.");
  const ctx = await contexts.loadContext(kind, refId);
  if (!ctx) throw notFound();
  const acc = await accessFor(user, ctx, { as, now });
  let conv = await Conversation.findOne({ kind, refId }).lean();
  if (!conv) {
    try {
      conv = (
        await Conversation.create({
          kind,
          refId,
          userId: ctx.userId,
          organizationId: ctx.organizationId,
          branchId: ctx.branchId,
          organizationType: ctx.orgType,
          title: ctx.title,
        })
      ).toObject();
    } catch (err) {
      // Both sides opened it at the same moment: the unique index keeps one.
      if (err && err.code === 11000) conv = await Conversation.findOne({ kind, refId }).lean();
      else throw err;
    }
  }
  if (conv.closedByAdmin && acc.canWrite) Object.assign(acc, { canWrite: false, writeBlock: "CLOSED_BY_PLATFORM" });
  const blocked = acc.side === "user" ? await OrgBlock.exists({ userId: ctx.userId, organizationId: ctx.organizationId }) : null;
  return conversationView(conv, ctx, acc, { blockedByMe: blocked });
}

async function get(user, id, { as = null, now = Date.now() } = {}) {
  const { conv, ctx, acc } = await conversationFor(user, id, { as, now });
  const blocked = acc.side === "user" ? await OrgBlock.exists({ userId: ctx.userId, organizationId: ctx.organizationId }) : null;
  return conversationView(conv, ctx, acc, { blockedByMe: blocked });
}

// ---- messages -----------------------------------------------------------------------------

/** A page of messages, newest first, and delivery marks for the reader's side. */
async function messages(user, id, { before = null, limit = 30, as = null, now = Date.now() } = {}) {
  const { conv, acc } = await conversationFor(user, id, { as, now });
  const n = Math.min(LIMITS.pageMax, Math.max(1, Number(limit) || 30));
  const filter = { conversationId: conv._id };
  if (before && isId(before)) {
    const last = await Message.findOne({ _id: before, conversationId: conv._id }).select("createdAt").lean();
    if (last) filter.$or = [{ createdAt: { $lt: last.createdAt } }, { createdAt: last.createdAt, _id: { $lt: last._id } }];
  }
  await markDelivered(conv, acc.side, now);
  const rows = await Message.find(filter).sort({ createdAt: -1, _id: -1 }).limit(n + 1).lean();
  return { items: rows.slice(0, n).map((m) => messageView(m, conv)), hasMore: rows.length > n };
}

/** Marks the other side's messages as received by this side's app. */
async function markDelivered(conv, side, now = Date.now()) {
  const other = side === "user" ? "org" : "user";
  const r = await Message.updateMany({ conversationId: conv._id, side: other, deliveredAt: null }, { $set: { deliveredAt: new Date(now) } });
  if (r.modifiedCount > 0) {
    const recipients = other === "user" ? [conv.userId] : await orgAudience(conv, { reply: false });
    for (const u of recipients) emitter(u, "conv:delivered", { conversationId: String(conv._id), side: other, at: new Date(now) });
    await require("./hub").serviceDelivered({ conv, side: other, at: now });
  }
}

async function delivered(user, id, { as = null, now = Date.now() } = {}) {
  const { conv, acc } = await conversationFor(user, id, { as, now });
  await markDelivered(conv, acc.side, now);
  return { ok: true };
}

/** Staff who should see (reply=false) or be told about (reply=true) this conversation. */
async function orgAudience(conv, { reply = false } = {}) {
  const ctx = await contexts.loadContext(conv.kind, conv.refId);
  if (!ctx) return [];
  const ms = await Membership.find({ organizationId: conv.organizationId, status: "active" }).select("userId role branchIds branchRoles").lean();
  const out = [];
  for (const m of ms) {
    if (same(m.userId, conv.userId)) continue;
    const perm = reply ? ctx.writePerm : ctx.readPerm;
    if (members.can(m, perm, { branchId: conv.branchId, type: ctx.orgType })) out.push(m.userId);
  }
  if (ctx.kind === "ambulance_trip" && ctx.driverUserId && !out.some((u) => same(u, ctx.driverUserId))) {
    const driver = ms.find((m) => same(m.userId, ctx.driverUserId));
    if (driver) out.push(driver.userId);
  }
  // Staff with a personal block with the person are left out.
  const Block = require("../../models/blockModel");
  const blocks = await Block.find({ $or: [{ blockerId: conv.userId, blockedId: { $in: out } }, { blockedId: conv.userId, blockerId: { $in: out } }] }).lean();
  const blocked = new Set(blocks.map((b) => (same(b.blockerId, conv.userId) ? String(b.blockedId) : String(b.blockerId))));
  return out.filter((u) => !blocked.has(String(u)));
}

function checkImage(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || !file.buffer.length) throw new ApplicationError(400, "FILE_REQUIRED", "Please choose a photo.");
  if (file.buffer.length > LIMITS.imageMaxBytes) throw new ApplicationError(413, "FILE_TOO_LARGE", "Photos can be up to 5 MB.");
  const mimeType = String(file.mimetype || "").toLowerCase();
  const type = IMAGE_TYPES[mimeType];
  if (!type || !type.sig(file.buffer)) throw new ApplicationError(400, "BAD_FILE_TYPE", "Please send a JPG, PNG or WEBP photo.");
  return { mimeType, ext: type.ext };
}

const roleOf = (acc) => (acc.side === "user" ? "requester" : acc.role);

/**
 * Sends a message. `body` = { clientId, type: text|image|location, text, location },
 * `file` = the photo for type image. A retry with the same clientId returns the first.
 */
async function send(user, id, body = {}, file = null, { as = null, now = Date.now() } = {}) {
  const { conv, ctx, acc } = await conversationFor(user, id, { as, now });
  if (!acc.canWrite) throw new ApplicationError(403, acc.writeBlock, WRITE_BLOCK_TEXT[acc.writeBlock] || "You can't send messages here.");
  const clientId = String(body.clientId || "").trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(clientId)) throw new ApplicationError(400, "BAD_CLIENT_ID", "Something went wrong. Please try again.");
  const existing = await Message.findOne({ conversationId: conv._id, senderId: user._id, clientId }).lean();
  if (existing) return { message: messageView(existing, conv), duplicate: true };

  const type = ["text", "image", "location"].includes(body.type) ? body.type : "text";
  const doc = { conversationId: conv._id, clientId, side: acc.side, senderId: user._id, type };
  if (body.replyTo) {
    const target = isId(body.replyTo) ? await Message.findOne({ _id: body.replyTo, conversationId: conv._id, withdrawnAt: null }).select("_id").lean() : null;
    if (!target) throw new ApplicationError(400, "REPLY_GONE", "The message you're replying to is no longer available.");
    doc.replyToMessageId = target._id;
  }
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (text.length > LIMITS.textMax) throw new ApplicationError(400, "TOO_LONG", `Messages can be up to ${LIMITS.textMax} characters.`);
  if (type === "text") {
    if (!text) throw new ApplicationError(400, "EMPTY", "Write a message first.");
    doc.text = text;
  } else if (type === "location") {
    const viewForLoc = acc.side === "org" || ctx.kind === "ambulance_trip";
    if (!viewForLoc) throw new ApplicationError(403, "LOCATION_NOT_ALLOWED", "Location can't be shared in this conversation.");
    const l = body.location || {};
    const lat = Number(l.latitude);
    const lng = Number(l.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new ApplicationError(400, "BAD_LOCATION", "That location isn't valid.");
    doc.location = { latitude: lat, longitude: lng, label: String(l.label || "").trim().slice(0, 120) };
    doc.text = text;
  } else {
    const t = checkImage(file);
    const saved = await storage().save(file, { ext: t.ext, folder: "chat_private" });
    doc.image = { ...saved, mimeType: t.mimeType, bytes: file.buffer.length, width: Number(body.width) || undefined, height: Number(body.height) || undefined };
    doc.text = text;
  }

  const recent = await Message.countDocuments({ conversationId: conv._id, senderId: user._id, createdAt: { $gte: new Date(now - 60000) } });
  if (recent >= LIMITS.perMinute) throw new ApplicationError(429, "TOO_FAST", "You're sending messages too quickly. Please wait a moment.");

  if (acc.side === "org") {
    const User = require("../../models/userMode");
    const me = await User.findById(user._id).select("name").lean();
    doc.senderName = (me && me.name) || "";
    doc.senderRole = roleOf(acc);
    doc.branchName = ctx.branch.name || "";
  } else {
    doc.senderName = user.name || "";
    doc.senderRole = "requester";
  }

  // Someone on the other side has the app open: it is delivered at once.
  const userAudience = [conv.userId];
  const staff = await orgAudience(conv, { reply: false });
  const receivers = acc.side === "user" ? staff : userAudience;
  if ((await Promise.all(receivers.map((u) => live.isConnected(u)))).some(Boolean)) doc.deliveredAt = new Date(now);

  let saved;
  try {
    saved = (await Message.create({ ...doc, createdAt: new Date(now), updatedAt: new Date(now) })).toObject();
  } catch (err) {
    if (err && err.code === 11000) {
      const again = await Message.findOne({ conversationId: conv._id, senderId: user._id, clientId }).lean();
      if (again) return { message: messageView(again, conv), duplicate: true };
    }
    throw err;
  }

  const preview = type === "image" ? "" : type === "location" ? "" : text.slice(0, 120);
  const unreadField = acc.side === "user" ? "orgUnread" : "userUnread";
  const mine = acc.side === "user"
    ? { userReadAt: new Date(now), userUnread: 0 }
    : { orgReadAt: new Date(now), orgUnread: 0, orgReadByName: doc.senderName };
  const before = await Conversation.findOneAndUpdate(
    { _id: conv._id },
    { $set: { lastMessageAt: new Date(now), lastMessage: { text: preview, type, side: acc.side }, ...mine }, $inc: { [unreadField]: 1, messageCount: 1 } },
    { new: false },
  ).lean();

  const out = messageView(saved, conv);
  const payload = { conversationId: String(conv._id), kind: conv.kind, message: out };
  for (const u of [...userAudience, ...staff]) emitter(u, "conv:message", payload);
  await require("./hub").serviceMessageSent({ conv, ctx, message: saved, side: acc.side, now });

  // The In-App record of the other side: once per burst of unread messages, and not while
  // they're reading. The phone notification is grouped per conversation (push.js).
  const prevUnread = before ? before[unreadField] || 0 : 0;
  const activeField = acc.side === "user" ? "orgActiveUntil" : "userActiveUntil";
  const notifiedField = acc.side === "user" ? "orgNotifiedAt" : "userNotifiedAt";
  const active = before && before[activeField] && new Date(before[activeField]).getTime() > now;
  const lastNotified = before && before[notifiedField] ? new Date(before[notifiedField]).getTime() : 0;
  if (!active && (prevUnread === 0 || now - lastNotified > LIMITS.renotifyMinutes * 60000)) {
    await Conversation.updateOne({ _id: conv._id }, { $set: { [notifiedField]: new Date(now) } });
    if (acc.side === "org") {
      await notifier({
        userId: conv.userId,
        title: `New message from ${orgName(ctx.org)}`,
        message: `About your ${ctx.title}. Open the conversation to read it.`,
        link: `/conversation/${conv._id}`,
        category: "chat",
        type: "service_chat",
        data: { conversationId: String(conv._id) },
        emailCopy: false,
        push: false,
      });
    } else {
      for (const u of await orgAudience(conv, { reply: true })) {
        await notifier({
          userId: u,
          title: "New message from a patient or requester",
          message: `About ${ctx.title} at ${ctx.branch.name}. Open the conversation to read it.`,
          link: `/conversation/${conv._id}?as=org`,
          category: "chat",
          type: "service_chat",
          data: { conversationId: String(conv._id), organizationId: String(conv.organizationId) },
          emailCopy: false,
          push: false,
        });
      }
    }
  }
  return { message: out, duplicate: false };
}

/** Marks everything from the other side as read by this side. */
async function markRead(user, id, { as = null, now = Date.now() } = {}) {
  const { conv, acc } = await conversationFor(user, id, { as, now });
  const other = acc.side === "user" ? "org" : "user";
  const at = new Date(now);
  await Message.updateMany({ conversationId: conv._id, side: other, readAt: null }, { $set: { readAt: at, deliveredAt: at } });
  await Message.updateMany({ conversationId: conv._id, side: other, deliveredAt: null }, { $set: { deliveredAt: at } });
  const activeUntil = new Date(now + LIMITS.activeSeconds * 1000);
  let set;
  if (acc.side === "user") set = { userUnread: 0, userReadAt: at, userActiveUntil: activeUntil };
  else {
    const User = require("../../models/userMode");
    const me = await User.findById(user._id).select("name").lean();
    set = { orgUnread: 0, orgReadAt: at, orgReadByName: (me && me.name) || "", orgActiveUntil: activeUntil };
  }
  await Conversation.updateOne({ _id: conv._id }, { $set: set });
  const recipients = other === "user" ? [conv.userId] : await orgAudience(conv, { reply: false });
  const evt = { conversationId: String(conv._id), side: acc.side, at, byName: acc.side === "org" ? set.orgReadByName : "" };
  for (const u of recipients) emitter(u, "conv:read", evt);
  // The reader's other devices and teammates update their unread badges.
  const mine = acc.side === "user" ? [conv.userId] : await orgAudience(conv, { reply: false });
  for (const u of mine) emitter(u, "conv:read_self", { conversationId: String(conv._id), side: acc.side });
  await require("./hub").serviceRead({ conv, side: acc.side, at });
  return { ok: true, readAt: at };
}

/** The sender withdraws their own message; a tombstone stays in the history. */
async function withdraw(user, id, messageId, { as = null, now = Date.now() } = {}) {
  const { conv } = await conversationFor(user, id, { as, now });
  if (!isId(messageId)) throw notFound();
  const m = await Message.findOneAndUpdate(
    { _id: messageId, conversationId: conv._id, senderId: user._id, withdrawnAt: null },
    { $set: { withdrawnAt: new Date(now) } },
    { new: true },
  ).lean();
  if (!m) throw new ApplicationError(404, "NOT_FOUND", "Only your own messages can be withdrawn.");
  const out = messageView(m, conv);
  for (const u of [conv.userId, ...(await orgAudience(conv, { reply: false }))]) emitter(u, "conv:withdrawn", { conversationId: String(conv._id), message: out });
  await require("./hub").messageChanged({ source: "service", message: m });
  return { message: out };
}

/** The bytes of a photo in the conversation, for someone who can read it. */
async function image(user, id, messageId, { as = null, now = Date.now() } = {}) {
  const { conv } = await conversationFor(user, id, { as, now });
  if (!isId(messageId)) throw notFound();
  const m = await Message.findOne({ _id: messageId, conversationId: conv._id }).lean();
  if (!m || !m.image || m.withdrawnAt) throw notFound();
  const buffer = await storage().read(m.image);
  return { buffer, mimeType: m.image.mimeType || "image/jpeg" };
}

// ---- typing ----------------------------------------------------------------------------------

const typingCache = new Map(); // `${userId}:${convId}` -> { at, side, name, recipients }
async function typing(userId, id, isTyping, { now = Date.now() } = {}) {
  if (!isId(id) || !isId(userId)) return;
  const key = `${userId}:${id}`;
  let entry = typingCache.get(key);
  // Access is re-checked at least every 5 seconds, so revoked staff stop within moments.
  if (!entry || now - entry.at > 5000) {
    const User = require("../../models/userMode");
    const user = await User.findById(userId).select("name chatMutedUntil").lean();
    if (!user) return;
    let r;
    try {
      r = await conversationFor(user, id, { now });
    } catch (_) {
      typingCache.delete(key);
      return;
    }
    if (!r.acc.canWrite) return;
    const recipients = r.acc.side === "user" ? await orgAudience(r.conv, { reply: false }) : [r.conv.userId];
    entry = { at: now, side: r.acc.side, name: r.acc.side === "org" ? user.name || "" : "", recipients };
    typingCache.set(key, entry);
    if (typingCache.size > 5000) typingCache.clear();
  }
  for (const u of entry.recipients) emitter(u, "conv:typing", { conversationId: String(id), side: entry.side, name: entry.name, typing: !!isTyping });
}

// ---- inboxes ---------------------------------------------------------------------------------

async function rowsView(convs, side) {
  if (!convs.length) return [];
  const Organization = require("../../models/organizationModel");
  const Branch = require("../../models/organizationBranchModel");
  const User = require("../../models/userMode");
  const [orgs, branches, users] = await Promise.all([
    Organization.find({ _id: { $in: convs.map((c) => c.organizationId) } }).select("tradingName legalName status type").lean(),
    Branch.find({ _id: { $in: convs.map((c) => c.branchId) } }).select("name").lean(),
    side === "org" ? User.find({ _id: { $in: convs.map((c) => c.userId) } }).select("name").lean() : [],
  ]);
  const old = new Set((await oldIds()).map(String));
  return convs.map((c) => {
    const o = orgs.find((x) => same(x._id, c.organizationId));
    return {
      id: String(c._id),
      kind: c.kind,
      title: c.title,
      organization: { id: String(c.organizationId), name: orgName(o), type: c.organizationType, verified: !!o && o.status === "verified" && !old.has(String(o._id)) },
      branchName: ((branches.find((b) => same(b._id, c.branchId)) || {}).name) || "",
      requesterName: side === "org" ? (users.find((u) => same(u._id, c.userId)) || { name: DELETED_NAME }).name || "" : "",
      lastMessageAt: c.lastMessageAt,
      lastMessage: c.lastMessage,
      unread: side === "user" ? c.userUnread : c.orgUnread,
      closedByPlatform: !!c.closedByAdmin,
    };
  });
}

/** The person's own conversations with organizations, newest first. */
async function inbox(user, { before = null, limit = 30 } = {}) {
  const n = Math.min(LIMITS.pageMax, Math.max(1, Number(limit) || 30));
  const filter = { userId: user._id, kind: { $in: contexts.KINDS }, messageCount: { $gt: 0 } };
  if (before) {
    const d = new Date(before);
    if (!Number.isNaN(d.getTime())) filter.lastMessageAt = { $lt: d };
  }
  const rows = await Conversation.find(filter).sort({ lastMessageAt: -1 }).limit(n + 1).lean();
  const unread = await Conversation.aggregate([{ $match: { userId: user._id, kind: { $in: contexts.KINDS }, userUnread: { $gt: 0 } } }, { $group: { _id: null, n: { $sum: 1 } } }]);
  return { items: await rowsView(rows.slice(0, n), "user"), hasMore: rows.length > n, unreadConversations: unread.length ? unread[0].n : 0 };
}

const READ_PERM_OF_TYPE = { bloodbank: "reservations.view", ambulance: "dispatch.view", hospital: "intake.view" };
/** The conversations of an organization this member may read, each limited to their branches. */
const readableKinds = (org, membership, branchId) =>
  contexts.KINDS.filter((k) => contexts.ADAPTERS[k].orgType === org.type && members.can(membership, contexts.ADAPTERS[k].readPerm, { branchId, type: org.type })).map((kind) => {
    const { branchIds } = members.limitTo(membership, contexts.ADAPTERS[kind].readPerm, org.type);
    return { kind, ...(branchId ? { branchId } : branchIds && branchIds.length ? { branchId: { $in: branchIds } } : {}) };
  });

/** The organization's conversations this staff member may read, newest first. */
async function orgInbox(user, orgId, { branchId = null, unread = false, before = null, limit = 30 } = {}) {
  if (!isId(orgId)) throw notFound();
  const Organization = require("../../models/organizationModel");
  const org = await Organization.findById(orgId).select("type status").lean();
  if (!org || (await isOld(org._id))) throw notFound();
  const membership = await Membership.findOne({ userId: user._id, organizationId: orgId, status: "active" }).lean();
  if (!membership || !["verified", "suspended"].includes(org.status)) throw notFound();
  const perm = READ_PERM_OF_TYPE[org.type];
  const filter = { organizationId: org._id, messageCount: { $gt: 0 } };
  if (members.can(membership, perm, { type: org.type })) {
    const only = branchId && isId(branchId) ? new mongoose.Types.ObjectId(String(branchId)) : null;
    if (only && !members.coversBranch(membership, only)) throw new ApplicationError(403, "NOT_YOUR_BRANCH", "You don't work at this branch.");
    const kinds = readableKinds(org, membership, only);
    // An empty $or is dropped, which would show every conversation: match nothing instead.
    filter.$or = kinds.length ? kinds : [{ _id: null }];
  } else if (org.type === "ambulance" && members.roleCan(membership.role, "trips.drive", org.type)) {
    const Trip = require("../../models/ambulanceTripModel");
    const trips = await Trip.find({ organizationId: org._id, driverUserId: user._id }).select("_id").sort({ createdAt: -1 }).limit(200).lean();
    filter.kind = "ambulance_trip";
    filter.refId = { $in: trips.map((t) => t._id) };
  } else {
    throw new ApplicationError(403, "NOT_ALLOWED", "Your role doesn't include messages.");
  }
  filter.userId = { $ne: user._id };
  if (unread) filter.orgUnread = { $gt: 0 };
  if (before) {
    const d = new Date(before);
    if (!Number.isNaN(d.getTime())) filter.lastMessageAt = { $lt: d };
  }
  const n = Math.min(LIMITS.pageMax, Math.max(1, Number(limit) || 30));
  const rows = await Conversation.find(filter).sort({ lastMessageAt: -1 }).limit(n + 1).lean();
  const { lastMessageAt, ...countFilter } = filter;
  const unreadCount = await Conversation.countDocuments({ ...countFilter, orgUnread: { $gt: 0 } });
  return { items: await rowsView(rows.slice(0, n), "org"), hasMore: rows.length > n, unreadConversations: unreadCount };
}

// ---- blocking and reporting ------------------------------------------------------------------

async function blockOrganization(user, orgId) {
  if (!isId(orgId)) throw notFound();
  // Only an organization the person actually has a conversation with can be blocked.
  if (!(await Conversation.exists({ userId: user._id, organizationId: orgId }))) throw notFound();
  await OrgBlock.updateOne({ userId: user._id, organizationId: orgId }, { $setOnInsert: { userId: user._id, organizationId: orgId } }, { upsert: true });
  return { blocked: true };
}

async function unblockOrganization(user, orgId) {
  if (!isId(orgId)) throw notFound();
  await OrgBlock.deleteOne({ userId: user._id, organizationId: orgId });
  return { blocked: false };
}

async function blockedOrganizations(user) {
  const rows = await OrgBlock.find({ userId: user._id }).sort({ createdAt: -1 }).lean();
  const Organization = require("../../models/organizationModel");
  const orgs = await Organization.find({ _id: { $in: rows.map((r) => r.organizationId) } }).select("tradingName legalName type").lean();
  return rows.map((r) => {
    const o = orgs.find((x) => same(x._id, r.organizationId));
    return { organizationId: String(r.organizationId), name: orgName(o), type: o ? o.type : "", since: r.createdAt };
  });
}

/** Reports the conversation, or one message in it, to the platform team. */
async function report(user, id, { messageId = null, reason, note = "" } = {}, { as = null, now = Date.now() } = {}) {
  const { conv, acc } = await conversationFor(user, id, { as, now });
  if (!Report.REASONS.includes(reason)) throw new ApplicationError(400, "BAD_REASON", "Choose a reason.", { reason: "Choose a reason." });
  const cleanNote = String(note || "").trim().slice(0, 500);
  if (reason === "other" && cleanNote.length < 5) throw new ApplicationError(400, "NOTE_REQUIRED", "Tell us what happened.", { note: "Tell us what happened." });
  let m = null;
  if (messageId) {
    if (!isId(messageId)) throw notFound();
    m = await Message.findOne({ _id: messageId, conversationId: conv._id }).lean();
    if (!m) throw notFound();
    if (m.side === acc.side) throw new ApplicationError(400, "OWN_SIDE", "You can only report messages from the other side.");
  }
  try {
    const r = await Report.create({
      conversationId: conv._id,
      messageId: m ? m._id : null,
      reporterId: user._id,
      reporterSide: acc.side,
      reason,
      note: cleanNote,
      reportedUserId: m ? m.senderId : acc.side === "org" ? conv.userId : null,
      reportedSide: acc.side === "user" ? "org" : "user",
      snapshot: m ? { text: m.text, type: m.type, senderName: m.senderName, sentAt: m.createdAt } : {},
    });
    try {
      await require("../adminNotificationService").notifyAdmins({
        title: "A service chat was reported",
        message: `A ${acc.side === "user" ? "person" : "staff member"} reported a conversation (${reason}).`,
        link: "/chat-monitor?tab=services",
        category: "safety",
      });
    } catch (_) { /* best effort */ }
    return { reported: true, id: String(r._id) };
  } catch (err) {
    if (err && err.code === 11000) return { reported: true, duplicate: true };
    throw err;
  }
}

// ---- admin ----------------------------------------------------------------------------------

let auditWriter = (entry) => require("../../controllers/admin/auditLogController").writeAuditLog(entry);
function setAuditWriter(fn) {
  auditWriter = fn;
}
async function adminAudit(admin, action) {
  try {
    await auditWriter({ actorId: admin._id, actorName: admin.name || admin.email || "Admin", action, category: "chats" });
  } catch (_) { /* best effort */ }
}

async function adminReports({ status = "open", page = 1 } = {}) {
  const filter = ["open", "dismissed", "actioned"].includes(status) ? { status } : {};
  const p = Math.max(1, Number(page) || 1);
  const [rows, total, open] = await Promise.all([
    Report.find(filter).sort({ createdAt: -1 }).skip((p - 1) * 50).limit(50).lean(),
    Report.countDocuments(filter),
    Report.countDocuments({ status: "open" }),
  ]);
  const convs = await Conversation.find({ _id: { $in: rows.map((r) => r.conversationId) } }).lean();
  const items = await rowsView(convs, "org");
  return {
    items: rows.map((r) => {
      const c = items.find((x) => x.id === String(r.conversationId)) || {};
      return {
        id: String(r._id),
        conversationId: String(r.conversationId),
        organization: c.organization || null,
        branchName: c.branchName || "",
        kind: c.kind || "",
        reporterSide: r.reporterSide,
        reason: r.reason,
        note: r.note,
        snapshot: r.snapshot,
        status: r.status,
        resolution: r.resolution,
        createdAt: r.createdAt,
      };
    }),
    total,
    open,
    page: p,
    limit: 50,
  };
}

/** One report with the messages around it. Opening it is written to the audit log. */
async function adminReport(admin, id) {
  if (!isId(id)) throw notFound();
  const r = await Report.findById(id).lean();
  if (!r) throw notFound();
  const conv = await Conversation.findById(r.conversationId).lean();
  if (!conv) throw notFound();
  let around = [];
  if (r.messageId) {
    const m = await Message.findById(r.messageId).lean();
    if (m) {
      const [older, newer] = await Promise.all([
        Message.find({ conversationId: conv._id, createdAt: { $lt: m.createdAt } }).sort({ createdAt: -1 }).limit(5).lean(),
        Message.find({ conversationId: conv._id, createdAt: { $gte: m.createdAt } }).sort({ createdAt: 1 }).limit(6).lean(),
      ]);
      around = [...older.reverse(), ...newer];
    }
  } else {
    around = (await Message.find({ conversationId: conv._id }).sort({ createdAt: -1 }).limit(10).lean()).reverse();
  }
  const [row] = await rowsView([conv], "org");
  const User = require("../../models/userMode");
  const reportedUser = r.reportedUserId ? await User.findById(r.reportedUserId).select("name chatMutedUntil isBanned").lean() : null;
  await adminAudit(admin, `Opened service chat report ${r._id} (${r.reason})`);
  return {
    report: { id: String(r._id), reason: r.reason, note: r.note, reporterSide: r.reporterSide, reportedSide: r.reportedSide, snapshot: r.snapshot, status: r.status, resolution: r.resolution, adminNote: r.adminNote, reviewedBy: r.reviewedBy, reviewedAt: r.reviewedAt, createdAt: r.createdAt, messageId: r.messageId ? String(r.messageId) : null },
    conversation: { ...row, closedByPlatform: !!conv.closedByAdmin, closedReason: conv.closedReason },
    reportedUser: reportedUser ? { id: String(reportedUser._id), name: reportedUser.name, mutedUntil: reportedUser.chatMutedUntil, banned: !!reportedUser.isBanned } : null,
    // Photos are not shown here: only that one was sent. Edited and deleted messages show
    // what was written first, which the participants no longer see.
    messages: around.map((m) => ({ ...messageView(m, conv), image: m.image && !m.withdrawnAt ? { hidden: true } : null, reported: r.messageId && same(m._id, r.messageId), deletedBySender: !!m.withdrawnAt, originalText: m.withdrawnAt ? m.text || "" : null, editedAt: m.editedAt || null, edits: (m.edits || []).map((e) => ({ text: e.text, at: e.at })) })),
  };
}

/** Closes a report: dismiss, mute the reported person's chat, or close the conversation. */
async function resolveReport(admin, id, { action, note = "", hours = 24 } = {}, { now = Date.now() } = {}) {
  if (!isId(id)) throw notFound();
  const r = await Report.findById(id).lean();
  if (!r) throw notFound();
  if (r.status !== "open") throw new ApplicationError(409, "ALREADY_RESOLVED", "This report was already handled.");
  if (!["dismiss", "mute", "close", "mute_and_close"].includes(action)) throw new ApplicationError(400, "BAD_ACTION", "Choose what to do.");
  const cleanNote = String(note || "").trim().slice(0, 500);
  const parts = [];
  if (action === "mute" || action === "mute_and_close") {
    if (!r.reportedUserId) throw new ApplicationError(400, "NO_PERSON", "There is no single person to mute for this report.");
    const h = Math.min(24 * 30, Math.max(1, Number(hours) || 24));
    const User = require("../../models/userMode");
    await User.updateOne({ _id: r.reportedUserId }, { $set: { chatMutedUntil: new Date(now + h * 3600000), chatMuteReason: cleanNote || "Reported in a service conversation" } });
    parts.push(`muted ${h}h`);
  }
  if (action === "close" || action === "mute_and_close") {
    await Conversation.updateOne({ _id: r.conversationId }, { $set: { closedByAdmin: true, closedReason: cleanNote } });
    parts.push("conversation closed");
  }
  const status = action === "dismiss" ? "dismissed" : "actioned";
  const done = await Report.findOneAndUpdate(
    { _id: r._id, status: "open" },
    { $set: { status, resolution: parts.join(", ") || "dismissed", adminNote: cleanNote, reviewedBy: admin.name || admin.email || "Admin", reviewedAt: new Date(now) } },
    { new: true },
  ).lean();
  if (!done) throw new ApplicationError(409, "ALREADY_RESOLVED", "This report was already handled.");
  // Other open reports about the same conversation close with it when it is closed.
  if (action === "close" || action === "mute_and_close") {
    await Report.updateMany({ conversationId: r.conversationId, status: "open" }, { $set: { status: "actioned", resolution: "conversation closed", reviewedBy: admin.name || "Admin", reviewedAt: new Date(now) } });
  }
  await adminAudit(admin, `Resolved service chat report ${r._id}: ${done.resolution}`);
  return { status: done.status, resolution: done.resolution };
}

module.exports = {
  LIMITS,
  WRITE_BLOCK_TEXT,
  setHooks,
  setAuditWriter,
  accessFor,
  conversationFor,
  requesterName,
  open,
  get,
  messages,
  delivered,
  markDelivered,
  send,
  markRead,
  withdraw,
  image,
  typing,
  inbox,
  orgInbox,
  orgAudience,
  blockOrganization,
  unblockOrganization,
  blockedOrganizations,
  report,
  adminReports,
  adminReport,
  resolveReport,
};
