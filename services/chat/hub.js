// One chat for every conversation in the app: donors and seekers about a blood request,
// and people and organizations about a blood bank request, a trip or a hospital request.
//
// Rules, all enforced here on every call:
// - A thread is loaded and authorized for the caller first (threads.js). Roles and the
//   context come from the request or the service, never from the app's current mode.
// - Edit: your own text or caption, for EDIT_MS, while you may write. Earlier texts are
//   kept for moderation and never sent to anyone in the conversation.
// - Delete for everyone: your own message, for DELETE_MS. The content stays in the
//   database for moderation; participants only ever receive the tombstone.
// - Delete for me, clear, delete conversation, pin, mute and archive change one person's
//   own view (chatStateModel.js) and nobody else's.
// - A block stops messages, reactions, typing, live location and calls on the server. The
//   history stays readable for both.
const crypto = require("crypto");
const { ApplicationError } = require("../organizations/applications");
const ChatState = require("../../models/chatStateModel");
const threads = require("./threads");
const live = require("./live");
const push = require("./push");
const { DELETED_NAME } = require("../../utils/deletedAccount");
const keys = require("./keys");

const { same, oid, typeOf, notFound, BLOCK_TEXT } = threads;
const LIMITS = Object.freeze({
  textMax: 2000,
  pageMax: 50,
  jumpMax: 200,
  editsMax: 20,
  pinsMax: 5,
  EDIT_MS: 15 * 60 * 1000,
  DELETE_MS: 60 * 60 * 1000,
  UNDO_MS: 60 * 1000,
  liveMinutesMax: 480,
});
const REACTIONS = ["❤️", "👍", "🙏", "😊", "😮", "😢"];
const FOREVER = new Date("2100-01-01T00:00:00Z");
const plainEmoji = (e) => String(e || "").replace(/\uFE0F/g, "");
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const ms = (d) => (d ? new Date(d).getTime() : 0);
const later = (a, b) => (ms(a) >= ms(b) ? a || null : b || null);
const fail = (status, code, message) => new ApplicationError(status, code, message);

// ---- one person's own state ------------------------------------------------------------

async function stateOf(userId, thread) {
  const st = (await ChatState.findOne({ userId, key: thread.key }).lean()) || {};
  // Chats deleted with an earlier version of the app were hidden per person.
  if (thread.source === "request" && thread.otherId) {
    const old = await require("../../models/chatDeletionModel").findOne({ userId, otherUserId: thread.otherId }).lean();
    if (old) return { ...st, clearedAt: later(st.clearedAt, old.deletedAt), hiddenAt: later(st.hiddenAt, old.deletedAt) };
  }
  return st;
}
const stateView = (st, now = Date.now()) => ({
  pinned: !!st.pinnedAt,
  archived: !!st.archivedAt,
  mutedUntil: ms(st.mutedUntil) > now ? new Date(st.mutedUntil).toISOString() : null,
});
const visible = (thread, userId, st) => ({ ...thread.base, deletedFor: { $ne: oid(userId) }, ...(st.clearedAt ? { createdAt: { $gt: new Date(st.clearedAt) } } : {}) });
const unreadOf = (thread, userId, st) => thread.Model.countDocuments({ ...visible(thread, userId, st), ...thread.unreadFilter, ...thread.notDeleted });

// ---- views -----------------------------------------------------------------------------

// Service messages keep the name they were sent with, which a deleted requester loses
const senderNameOf = (thread, m) => (thread.other.deleted && m.side === "user" ? DELETED_NAME : m.senderName || thread.nameOf(m.senderId));

function replyView(thread, original, id) {
  if (!original || thread.isDeleted(original)) return { id: String(id), deleted: true };
  return {
    id: String(original._id),
    senderId: String(original.senderId),
    senderName: senderNameOf(thread, original),
    side: original.side || null,
    type: typeOf(original),
    text: String(original.text || "").slice(0, 200),
  };
}

function messageView(thread, m, originals = new Map()) {
  const mine = same(m.senderId, thread.me.userId);
  const head = {
    id: String(m._id),
    key: thread.key,
    clientId: m.clientId || null,
    senderId: String(m.senderId),
    senderName: senderNameOf(thread, m),
    senderRole: m.senderRole || null,
    // "team": a colleague on the organization's side
    from: mine ? "me" : m.side && m.side === thread.side ? "team" : "them",
    createdAt: new Date(m.createdAt).toISOString(),
    deliveredAt: m.deliveredAt || null,
    readAt: m.readAt || (m.isRead ? m.deliveredAt || m.createdAt : null),
  };
  if (thread.isDeleted(m)) return { ...head, type: "deleted", text: "", image: null, location: null, replyTo: null, reactions: [], editedAt: null };
  const type = typeOf(m);
  const age = ms(m.createdAt);
  return {
    ...head,
    type,
    text: m.text || "",
    image: type === "image" ? { width: m.image.width || null, height: m.image.height || null, path: thread.imageUrl(m) || `/chats/${thread.key}/messages/${m._id}/image` } : null,
    location: type === "location" ? { latitude: m.location.latitude, longitude: m.location.longitude, label: m.location.label || "", isLive: !!m.location.isLive, expiresAt: m.location.expiresAt || null } : null,
    replyTo: m.replyToMessageId ? replyView(thread, originals.get(String(m.replyToMessageId)), m.replyToMessageId) : null,
    reactions: (m.reactions || []).map((r) => ({ userId: String(r.userId), emoji: r.emoji, name: thread.nameOf(r.userId) })),
    editedAt: m.editedAt || null,
    ...(mine
      ? {
          editableUntil: type === "location" ? null : new Date(age + LIMITS.EDIT_MS).toISOString(),
          deletableUntil: new Date(age + LIMITS.DELETE_MS).toISOString(),
        }
      : {}),
  };
}

async function views(thread, rows) {
  const ids = [...new Set(rows.map((m) => m.replyToMessageId).filter(Boolean).map(String))];
  const found = ids.length ? await thread.Model.find({ ...thread.base, _id: { $in: ids } }).lean() : [];
  const originals = new Map(found.map((m) => [String(m._id), m]));
  // Names of the staff who reacted (a person's own name is already known)
  if (thread.source === "service") {
    const who = [...new Set(rows.flatMap((m) => (m.reactions || []).map((r) => String(r.userId))))];
    if (who.length) {
      const users = await require("../../models/userMode").find({ _id: { $in: who } }).select("name").lean();
      const names = new Map(users.map((u) => [String(u._id), u.name || ""]));
      thread = { ...thread, nameOf: (id) => names.get(String(id)) ?? DELETED_NAME };
    }
  }
  return rows.map((m) => messageView(thread, m, originals));
}

const reference = (id) => String(id).slice(-6).toUpperCase();

const TIMELINE = {
  v2_accept: "accepted",
  v2_choose: "seeker_selected",
  v2_cancel_selection: "selection_cancelled",
  v2_confirm_arrangement: "arrangement_confirmed",
  v2_extend_start_time: "start_extended",
  v2_donation_started: "donation_started",
  v2_appointment_date_changed: "date_changed",
};

/** The steps the request went through, shown as lines between the messages. */
async function requestTimeline(thread) {
  const RequestEvent = require("../../models/requestEventModel");
  const rows = await RequestEvent.find({ requestId: thread.card._id, type: { $in: Object.keys(TIMELINE) } }).sort({ at: 1 }).limit(50).lean();
  const lc = thread.card.lc || {};
  const out = rows.map((r) => ({ status: TIMELINE[r.type], at: r.at }));
  if (lc.needsAttentionAt) out.push({ status: "needs_attention", at: lc.needsAttentionAt });
  if (lc.final && lc.final.status) out.push({ status: lc.final.status, at: lc.final.at });
  return out.filter((x) => x.at).sort((a, b) => ms(a.at) - ms(b.at));
}

async function requestContext(thread, now) {
  const { cardView } = require("../requestLifecycle/view");
  const { card } = thread;
  const donor = card.donorId && card.donorId._id ? card.donorId : null;
  const plain = { ...card, seekerId: card.seekerId && card.seekerId._id ? card.seekerId._id : card.seekerId, donorId: donor ? donor._id : card.donorId };
  const donorDoc = donor ? { ...donor, userId: donor.userId && donor.userId._id ? donor.userId._id : donor.userId } : null;
  const view = cardView(plain, thread.me.role, new Date(now), { donor: donorDoc, seekerDeleted: thread.me.role === "donor" && !!thread.other.deleted, donorDeleted: thread.me.role === "seeker" && !!thread.other.deleted });
  // Actions belong to the request's own screen
  delete view.allowedActions;
  const BloodRequest = require("../../models/bloodRequestModel");
  const RequestUnit = require("../../models/requestUnitModel");
  const lc = card.lc || {};
  const [parent, unit] = await Promise.all([
    isId(lc.parentRequestId) ? BloodRequest.findById(lc.parentRequestId).select("unitsTotal campaign notes").lean() : null,
    isId(lc.unitId) ? RequestUnit.findById(lc.unitId).select("index").lean() : null,
  ]);
  return {
    type: "request",
    reference: reference(lc.parentRequestId || card._id),
    card: view,
    unitsTotal: (parent && parent.unitsTotal) || 1,
    unitNumber: unit && Number.isFinite(unit.index) ? unit.index : null,
    campaign: parent && parent.campaign ? { status: parent.campaign.status, deadline: parent.campaign.cd, unlimited: !!parent.campaign.unlimited, decisionDueAt: parent.campaign.decisionDueAt } : null,
    timeline: await requestTimeline(thread),
  };
}

async function serviceContext(thread) {
  const { ctx, conv, side } = thread;
  return {
    type: "service",
    reference: reference(ctx.refId),
    organization: { id: String(ctx.organizationId), name: ctx.org.tradingName || ctx.org.legalName || "", type: ctx.orgType, verified: ctx.org.status === "verified" && !(await require("../bloodBank/oldRecords").isOld(ctx.organizationId)) },
    branch: { name: ctx.branch.name || "", city: (ctx.branch.address && ctx.branch.address.city) || "", phone: ctx.branch.phone || "" },
    status: ctx.status,
    open: ctx.open,
    endedAt: ctx.endedAt,
    title: ctx.title,
    summary: ctx.summary,
    path: side === "user" ? ctx.userPath : ctx.staffPath(String(ctx.organizationId)),
    branchLocation:
      side === "org" && ctx.branch.location && Array.isArray(ctx.branch.location.coordinates) ? { longitude: ctx.branch.location.coordinates[0], latitude: ctx.branch.location.coordinates[1] } : null,
    closedByPlatform: !!conv.closedByAdmin,
    timeline: ctx.history,
  };
}

/** Online status, only between two people who can still talk and only if it is shared. */
async function presenceOf(thread) {
  if (thread.source !== "request" || !thread.other.userId || thread.blocked || !thread.access.read) return null;
  const { readPrefs } = require("../../utils/notificationPrefs");
  const u = await require("../../models/userMode").findById(thread.other.userId).select("lastSeen notificationPrefs").lean();
  if (!u || readPrefs(u).onlineStatus === false) return null;
  // Only a live connection counts: the stored flag can be left over from a crash.
  const online = await live.isConnected(thread.other.userId);
  return { online, lastSeen: online ? null : u.lastSeen || null };
}

const blockText = (thread) => {
  const { WRITE_BLOCK_TEXT } = require("./conversations");
  return thread.access.block ? BLOCK_TEXT[thread.access.block] || WRITE_BLOCK_TEXT[thread.access.block] || "" : "";
};

async function get(user, key, { now = Date.now() } = {}) {
  const thread = await threads.load(user, key);
  const st = await stateOf(user._id, thread);
  const [context, presence, unread] = await Promise.all([
    thread.source === "request" ? requestContext(thread, now) : serviceContext(thread),
    presenceOf(thread),
    thread.access.read ? unreadOf(thread, user._id, st) : 0,
  ]);
  return {
    key: thread.key,
    kind: thread.kind,
    me: thread.me,
    other: { ...thread.other, presence },
    access: { read: thread.access.read, write: thread.access.write, block: thread.access.block, text: blockText(thread) },
    blockedByMe: thread.blockedByMe,
    canBlock: thread.source === "request" ? !!thread.other.userId : thread.side === "user",
    canManage: thread.side !== "org",
    canShareLocation: thread.access.write && thread.canShareLocation,
    canShareLive: thread.access.write && thread.source === "request",
    call: thread.source === "request" && thread.access.write ? { requestId: thread.id, userId: thread.other.userId } : null,
    context,
    unread,
    state: stateView(st, now),
    limits: { textMax: LIMITS.textMax, editMinutes: LIMITS.EDIT_MS / 60000, deleteMinutes: LIMITS.DELETE_MS / 60000 },
    serverTime: new Date(now).toISOString(),
  };
}

// ---- history ---------------------------------------------------------------------------

const requireRead = (thread) => {
  if (!thread.access.read) throw fail(403, thread.access.block || "NOT_OPEN", blockText(thread));
};
const requireWrite = (thread) => {
  if (!thread.access.write) throw fail(403, thread.access.block || "CLOSED", blockText(thread) || "You can't send messages here.");
};
function cursorFilter(raw) {
  const m = /^(\d{1,15})_([a-f0-9]{24})$/i.exec(String(raw));
  if (!m) throw fail(400, "BAD_CURSOR", "Invalid pagination cursor.");
  const at = new Date(Number(m[1]));
  return { $or: [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: oid(m[2]) } }] };
}

/**
 * A page of messages, oldest first. `before` continues an older page; `until` loads down
 * to one message in one go (a tap on a quoted message). The first page names the first
 * unread message, for the "unread messages" line.
 */
async function messages(user, key, { before = null, until = null, limit = 30, now = Date.now() } = {}) {
  const thread = await threads.load(user, key);
  requireRead(thread);
  const st = await stateOf(user._id, thread);
  const and = [visible(thread, user._id, st)];
  if (before) and.push(cursorFilter(before));
  let n = Math.min(LIMITS.pageMax, Math.max(1, Number(limit) || 30));
  if (until) {
    const target = isId(until) ? await thread.Model.findOne({ $and: [and[0], { _id: until }] }).select("createdAt").lean() : null;
    if (!target) throw fail(404, "MESSAGE_GONE", "This message is no longer available.");
    and.push({ createdAt: { $gte: target.createdAt } });
    n = LIMITS.jumpMax;
  }
  const filter = { $and: and };
  if (thread.source === "service") await require("./conversations").delivered(user, thread.id, { as: thread.side, now });
  const [rows, firstUnread, unread] = await Promise.all([
    thread.Model.find(filter).sort({ createdAt: -1, _id: -1 }).limit(n + 1).lean(),
    before || until ? null : thread.Model.findOne({ ...visible(thread, user._id, st), ...thread.unreadFilter, ...thread.notDeleted }).sort({ createdAt: 1, _id: 1 }).select("_id").lean(),
    before || until ? 0 : unreadOf(thread, user._id, st),
  ]);
  const page = rows.slice(0, n).reverse();
  let hasMore = rows.length > n;
  if (until && !hasMore) hasMore = !!(page.length && (await thread.Model.exists({ $and: [visible(thread, user._id, st), cursorFilter(`${ms(page[0].createdAt)}_${page[0]._id}`)] })));
  return {
    items: await views(thread, page),
    hasMore,
    nextCursor: page.length ? `${ms(page[0].createdAt)}_${page[0]._id}` : null,
    ...(before || until ? {} : { unread, firstUnreadId: firstUnread ? String(firstUnread._id) : null }),
  };
}

// ---- live events -----------------------------------------------------------------------

/** Sends one event about a message to everyone in the conversation, each in their own view. */
async function broadcast(thread, message, event, extra = async () => ({})) {
  for (const r of await thread.recipients()) {
    const mine = viewerThread(thread, r);
    const [view] = await views(mine, [message]);
    live.emit(r.userId, event, { key: r.key, message: view, ...(await extra(r)) });
  }
}
/** The thread as one recipient sees it, for building their view of a message. */
function viewerThread(thread, r) {
  if (same(r.userId, thread.me.userId) && r.key === thread.key) return thread;
  if (thread.source === "request") return thread.flip();
  return { ...thread, key: r.key, side: r.key[0] === "o" ? "org" : "user", me: { userId: r.userId } };
}

const isMuted = (st) => !!(st && ms(st.mutedUntil) > Date.now());

async function announce(thread, message, now) {
  const recipients = await thread.recipients();
  const states = new Map((await ChatState.find({ $or: recipients.map((r) => ({ userId: r.userId, key: r.key })) }).lean()).map((s) => [`${s.userId}:${s.key}`, s]));
  const sender = thread.source === "request" || thread.side === "org" ? { name: thread.source === "request" ? thread.me.name : thread.ctx.org.tradingName || thread.ctx.org.legalName || "", photo: thread.source === "request" ? thread.me.photo : "" } : { name: thread.me.name, photo: thread.me.photo };
  await broadcast(thread, message, "chat:message", async (r) => ({ sender, muted: isMuted(states.get(`${r.userId}:${r.key}`)) }));
  const fromSide = thread.side || null;
  for (const r of recipients) {
    if (same(r.userId, message.senderId)) continue;
    if (fromSide && r.key[0] === (fromSide === "org" ? "o" : "s")) continue; // colleagues
    if (await live.isViewing(r.userId, r.key)) continue;
    push.notify({ userId: r.userId, key: r.key, snapshot: () => snapshot(thread, r), now }).catch((e) => console.error("chat notification failed:", e.message));
  }
}

/** Everything one person has not read in a conversation, for its notification. */
async function snapshot(thread, r) {
  const v = viewerThread(thread, r);
  const forRequest = thread.source === "request";
  const unreadFilter = forRequest ? v.unreadFilter : { side: v.side === "org" ? "user" : "org", readAt: null };
  const st = await stateOf(r.userId, forRequest ? v : { ...v, source: "service" });
  const filter = { ...visible(v, r.userId, st), ...unreadFilter, ...thread.notDeleted };
  const [rows, unread] = await Promise.all([thread.Model.find(filter).sort({ createdAt: -1, _id: -1 }).limit(push.LINES).lean(), thread.Model.countDocuments(filter)]);
  const other = forRequest ? v.other : v.side === "user" ? { name: thread.ctx.org.tradingName || thread.ctx.org.legalName || "", photo: "" } : { name: await require("./conversations").requesterName(thread.conv.userId), photo: "" };
  return { messages: rows.reverse(), unread, title: other.name, photo: other.photo, otherUserId: other.userId || null, ...(forRequest ? {} : { serviceTitle: thread.ctx.title }) };
}

/** This person's notifications as they should be now, for a phone that was offline. */
const notifications = (user) => push.current(user._id, async (key) => {
  const thread = await threads.load(user, key);
  return thread.access.read ? snapshot(thread, { userId: String(user._id), key: thread.key }) : null;
});

/**
 * A phone with this conversation on screen lost its connection. Until the server noticed, new
 * messages counted as read at once: those after `since`, the last sign of life, were never seen
 * unless the app itself said so. They become unread again and are notified.
 */
async function viewLost(userId, key, since) {
  if (await live.isViewing(userId, key)) return; // back already, or open on another phone
  const user = await require("../../models/userMode").findById(userId);
  if (!user) return;
  const thread = await threads.load(user, key);
  const st = await ChatState.findOne({ userId, key }).select("readAt").lean();
  const created = { $gt: new Date(Math.max(since, ms(st && st.readAt))) };
  if (thread.source === "request") {
    // Read by the server itself: both times are the same
    const { modifiedCount } = await thread.Model.updateMany(
      { ...thread.base, ...thread.incoming, isRead: true, createdAt: created, $expr: { $eq: ["$readAt", "$createdAt"] } },
      { $set: { isRead: false, readAt: null, deliveredAt: null } },
    );
    if (!modifiedCount) return;
    live.emit(userId, "chat:state", { key });
  } else if (!(await thread.Model.exists({ ...thread.base, ...thread.unreadFilter, ...thread.notDeleted, createdAt: created }))) return;
  await push.notify({ userId, key, snapshot: () => snapshot(thread, { userId: String(userId), key }) });
}

/** A changed or removed message must not stay readable in a notification. */
async function refreshNotifications(thread, message) {
  for (const r of await thread.recipients()) {
    if (same(r.userId, message.senderId)) continue;
    push.notify({ userId: r.userId, key: r.key, snapshot: () => snapshot(thread, r), quiet: true }).catch(() => {});
  }
}

// ---- sending ---------------------------------------------------------------------------

function cleanLocation(l, now) {
  const lat = Number(l && l.latitude);
  const lng = Number(l && l.longitude);
  if (!l || l.latitude == null || l.longitude == null || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw fail(400, "BAD_LOCATION", "That location isn't valid.");
  const out = { latitude: lat, longitude: lng, label: String(l.label || "").trim().slice(0, 200) };
  if (l.isLive === true || l.isLive === "true") {
    const minutes = Math.min(LIMITS.liveMinutesMax, Math.max(1, Number(l.durationMinutes) || 15));
    Object.assign(out, { isLive: true, expiresAt: new Date(now + minutes * 60000) });
  }
  return out;
}
const parsed = (v) => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch (_) {
    return null;
  }
};

/** `body` = { clientId, text, location, replyTo, width, height }, `file` = a photo. */
async function send(user, key, body = {}, file = null, { now = Date.now() } = {}) {
  const thread = await threads.load(user, key);
  const type = file ? "image" : body.location ? "location" : "text";
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (thread.source === "service") {
    const conversations = require("./conversations");
    const r = await conversations.send(user, thread.id, { ...body, type, text, location: parsed(body.location), replyTo: body.replyTo || null }, file, { as: thread.side, now });
    const [view] = await views(thread, [await thread.Model.findById(r.message.id).lean()]);
    return { message: view, duplicate: r.duplicate };
  }

  const clientId = String(body.clientId || "").trim();
  if (!CLIENT_ID.test(clientId)) throw fail(400, "BAD_CLIENT_ID", "Something went wrong. Please try again.");
  const mine = { ...thread.base, senderId: user._id, clientId };
  const existing = await thread.Model.findOne(mine).lean();
  if (existing) return { message: (await views(thread, [existing]))[0], duplicate: true };
  requireWrite(thread);
  if (text.length > LIMITS.textMax) throw fail(400, "TOO_LONG", `Messages can be up to ${LIMITS.textMax} characters.`);
  if (type === "text" && !text) throw fail(400, "EMPTY", "Write a message first.");

  const doc = { requestId: thread.card._id, senderId: user._id, receiverId: thread.other.userId, clientId, text };
  if (type === "location") doc.location = cleanLocation(parsed(body.location), now);
  if (body.replyTo) {
    const target = isId(body.replyTo) ? await thread.Model.findOne({ ...thread.base, ...thread.notDeleted, _id: body.replyTo }).select("_id").lean() : null;
    if (!target) throw fail(400, "REPLY_GONE", "The message you're replying to is no longer available.");
    doc.replyToMessageId = target._id;
  }
  if (type === "image") doc.image = { ...(await savePhoto(file, thread.id)), width: Number(body.width) || undefined, height: Number(body.height) || undefined };

  const [viewing, connected] = await Promise.all([live.isViewing(thread.other.userId, keys.ofRequest(thread.id)), live.isConnected(thread.other.userId)]);
  const at = new Date(now);
  if (viewing || connected) doc.deliveredAt = at;
  if (viewing) Object.assign(doc, { isRead: true, readAt: at });
  let saved;
  try {
    saved = (await thread.Model.create({ ...doc, createdAt: at, updatedAt: at })).toObject();
  } catch (err) {
    const again = err && err.code === 11000 ? await thread.Model.findOne(mine).lean() : null;
    if (!again) throw err;
    return { message: (await views(thread, [again]))[0], duplicate: true };
  }
  await announce(thread, saved, now);
  legacy.message(thread, saved);
  scan(thread, saved);
  return { message: (await views(thread, [saved]))[0], duplicate: false };
}

async function savePhoto(file, requestId) {
  const docs = require("../organizations/documentStorage");
  if (!file || !Buffer.isBuffer(file.buffer) || !file.buffer.length) throw fail(400, "FILE_REQUIRED", "Please choose a photo.");
  if (file.buffer.length > 5 * 1024 * 1024) throw fail(413, "FILE_TOO_LARGE", "Photos can be up to 5 MB.");
  let checked;
  try {
    checked = docs.checkDocumentFile(file);
  } catch (_) {
    checked = null;
  }
  if (!checked || checked.mimeType === "application/pdf") throw fail(400, "BAD_FILE_TYPE", "Please send a JPG, PNG or WEBP photo.");
  const saved = await docs.getDocumentStorage().save(file, { ext: checked.ext, folder: "chat_private_ds" });
  const imageKey = crypto.randomBytes(16).toString("hex");
  return { url: `/chat/${requestId}/image/${imageKey}`, key: imageKey, storage: { provider: saved.provider, publicId: saved.publicId, format: saved.format }, mimeType: checked.mimeType };
}

/** The automatic safety check of donor and seeker chat; never delays or blocks a message. */
function scan(thread, message) {
  if (thread.source !== "request" || !message.text) return;
  try {
    Promise.resolve(require("../chatModerationService").scanAndFlag({ message, senderId: message.senderId, receiverId: message.receiverId, requestId: thread.id })).catch(() => {});
  } catch (_) { /* best effort */ }
}

/** A message stored by the service chat code: tell everyone in the shared format. */
async function serviceMessageSent({ conv, ctx, message, side, now }) {
  const thread = await threadOfService(conv, ctx, message.senderId, side, message.senderName);
  await announce(thread, message, now);
}
async function threadOfService(conv, ctx, userId, side, name = "") {
  const conversations = require("./conversations");
  const base = threads.serviceBase;
  return {
    ...base,
    kind: conv.kind,
    key: keys.ofService(conv._id, side),
    id: String(conv._id),
    conv,
    ctx,
    side,
    me: { userId: String(userId), name, photo: "" },
    other: {},
    base: { conversationId: conv._id },
    recipients: async () => [
      { userId: String(conv.userId), key: keys.ofService(conv._id, "user") },
      ...(await conversations.orgAudience(conv, { reply: false })).map((u) => ({ userId: String(u), key: keys.ofService(conv._id, "org") })),
    ],
    imageUrl: () => null,
    nameOf: () => "",
  };
}

// ---- changing a message ----------------------------------------------------------------

async function ownMessage(thread, user, id) {
  const m = isId(id) ? await thread.Model.findOne({ ...thread.base, _id: id }).lean() : null;
  if (!m || (m.deletedFor || []).some((u) => same(u, user._id))) throw fail(404, "MESSAGE_GONE", "This message is no longer available.");
  return m;
}

async function afterChange(thread, m) {
  await broadcast(thread, m, "chat:updated");
  await refreshNotifications(thread, m);
  if (thread.source === "service") await refreshPreview(thread.conv._id);
}
/** The last message and unread counts of a service conversation, counted again. */
async function refreshPreview(conversationId) {
  const Conversation = require("../../models/conversationModel");
  const { Model } = threads.serviceBase;
  const last = await Model.findOne({ conversationId }).sort({ createdAt: -1, _id: -1 }).lean();
  if (!last) return;
  const count = (side) => Model.countDocuments({ conversationId, side, readAt: null, withdrawnAt: null });
  const [userUnread, orgUnread] = await Promise.all([count("org"), count("user")]);
  await Conversation.updateOne({ _id: conversationId }, { $set: { userUnread, orgUnread, lastMessage: { type: last.withdrawnAt ? "withdrawn" : last.type, side: last.side, text: last.withdrawnAt || last.type !== "text" ? "" : last.text.slice(0, 120) } } });
}
/** The older service endpoints changed a message. */
async function messageChanged({ message }) {
  const Conversation = require("../../models/conversationModel");
  const conv = await Conversation.findById(message.conversationId).lean();
  const ctx = conv && (await require("./contexts").loadContext(conv.kind, conv.refId));
  if (!ctx) return;
  await afterChange(await threadOfService(conv, ctx, message.senderId, message.side), message);
}

async function edit(user, key, id, { text } = {}, { now = Date.now() } = {}) {
  const thread = await threads.load(user, key);
  requireWrite(thread);
  const m = await ownMessage(thread, user, id);
  if (!same(m.senderId, user._id)) throw fail(403, "NOT_YOURS", "You can only edit your own messages.");
  if (thread.isDeleted(m)) throw fail(409, "MESSAGE_GONE", "This message was deleted.");
  const type = typeOf(m);
  if (type === "location") throw fail(400, "NOT_EDITABLE", "A shared location can't be edited.");
  const next = typeof text === "string" ? text.trim() : "";
  if (!next && type === "text") throw fail(400, "EMPTY", "Write a message first.");
  if (next.length > LIMITS.textMax) throw fail(400, "TOO_LONG", `Messages can be up to ${LIMITS.textMax} characters.`);
  if (now - ms(m.createdAt) > LIMITS.EDIT_MS) throw fail(409, "EDIT_TOO_LATE", `Messages can be edited for ${LIMITS.EDIT_MS / 60000} minutes after sending.`);
  if ((m.edits || []).length >= LIMITS.editsMax) throw fail(409, "EDIT_LIMIT", "This message was edited too many times.");
  if (next === (m.text || "")) return { message: (await views(thread, [m]))[0] };
  const at = new Date(now);
  const saved = await thread.Model.findOneAndUpdate(
    { ...thread.base, ...thread.notDeleted, _id: m._id, senderId: user._id, text: m.text || "" },
    { $set: { text: next, editedAt: at }, $push: { edits: { text: m.text || "", at } } },
    { new: true },
  ).lean();
  if (!saved) throw fail(409, "CHANGED", "This message changed. Please try again.");
  await afterChange(thread, saved);
  scan(thread, saved);
  return { message: (await views(thread, [saved]))[0] };
}

async function remove(user, key, id, { everyone = false } = {}, { now = Date.now() } = {}) {
  const thread = await threads.load(user, key);
  requireRead(thread);
  const m = await ownMessage(thread, user, id);
  if (!everyone) {
    await thread.Model.updateOne({ _id: m._id }, { $addToSet: { deletedFor: user._id } });
    live.emit(user._id, "chat:hidden", { key: thread.key, ids: [String(m._id)] });
    return { hidden: true, id: String(m._id) };
  }
  if (!same(m.senderId, user._id)) throw fail(403, "NOT_YOURS", "You can only delete your own messages for everyone.");
  if (thread.isDeleted(m)) return { message: (await views(thread, [m]))[0] };
  if (now - ms(m.createdAt) > LIMITS.DELETE_MS) throw fail(409, "DELETE_TOO_LATE", "This message is too old to delete for everyone. You can still delete it for yourself.");
  const set = thread.tombstone(new Date(now));
  if (m.location && m.location.isLive) set["location.isLive"] = false;
  const saved = await thread.Model.findOneAndUpdate({ _id: m._id }, { $set: set }, { new: true }).lean();
  await afterChange(thread, saved);
  legacy.deleted(thread, saved);
  return { message: (await views(thread, [saved]))[0] };
}

async function react(user, key, id, { emoji = null } = {}) {
  const thread = await threads.load(user, key);
  requireWrite(thread);
  const chosen = emoji ? REACTIONS.find((r) => plainEmoji(r) === plainEmoji(emoji)) : null;
  if (emoji && !chosen) throw fail(400, "BAD_REACTION", "That reaction isn't supported.");
  const m = await ownMessage(thread, user, id);
  if (thread.isDeleted(m)) throw fail(409, "MESSAGE_GONE", "This message was deleted.");
  // Two atomic steps, so people reacting at the same moment never overwrite each other
  await thread.Model.updateOne({ _id: m._id }, { $pull: { reactions: { userId: user._id } } });
  if (chosen) await thread.Model.updateOne({ _id: m._id, "reactions.userId": { $ne: user._id } }, { $push: { reactions: { userId: user._id, emoji: chosen } } });
  const saved = await thread.Model.findById(m._id).lean();
  await broadcast(thread, saved, "chat:updated");
  legacy.reaction(thread, saved);
  return { message: (await views(thread, [saved]))[0] };
}

// ---- live location (donor and seeker chat) -------------------------------------------------

async function liveMessage(thread, user, id, now) {
  const m = await ownMessage(thread, user, id);
  if (!same(m.senderId, user._id) || !m.location || !m.location.isLive || thread.isDeleted(m)) throw fail(404, "NOT_LIVE", "No active live share found.");
  if (m.location.expiresAt && ms(m.location.expiresAt) <= now) throw fail(410, "LIVE_ENDED", "This live share has ended.");
  return m;
}
async function setLive(thread, m, set) {
  const saved = await thread.Model.findOneAndUpdate({ _id: m._id }, { $set: set }, { new: true }).lean();
  const l = saved.location;
  for (const r of await thread.recipients()) live.emit(r.userId, "chat_location_update", { key: r.key, requestId: thread.id, messageId: String(m._id), latitude: l.latitude, longitude: l.longitude, isLive: !!l.isLive, expiresAt: l.expiresAt });
  return { message: (await views(thread, [saved]))[0] };
}
async function moveLive(user, key, id, body = {}, { now = Date.now() } = {}) {
  const thread = await threads.load(user, key);
  requireWrite(thread);
  const at = cleanLocation(body, now);
  const m = await liveMessage(thread, user, id, now);
  return setLive(thread, m, { "location.latitude": at.latitude, "location.longitude": at.longitude });
}
/** Stopping always works, also after the chat closed or a block. */
async function stopLive(user, key, id, { now = Date.now() } = {}) {
  const thread = await threads.load(user, key);
  const m = await liveMessage(thread, user, id, now);
  return setLive(thread, m, { "location.isLive": false });
}

// ---- read marks --------------------------------------------------------------------------

async function read(user, key, { now = Date.now() } = {}) {
  const thread = await threads.load(user, key);
  requireRead(thread);
  if (thread.source === "service") {
    await require("./conversations").markRead(user, thread.id, { as: thread.side, now });
    return { ok: true };
  }
  const at = new Date(now);
  const filter = { ...thread.base, ...thread.unreadFilter };
  const rows = await thread.Model.find(filter).select("_id").lean();
  if (rows.length) {
    const ids = rows.map((r) => r._id);
    await thread.Model.updateMany({ _id: { $in: ids } }, { $set: thread.readSet(at) });
    await thread.Model.updateMany({ _id: { $in: ids }, deliveredAt: null }, { $set: { deliveredAt: at } });
    live.emit(thread.other.userId, "chat:receipt", { key: thread.key, type: "read", at: at.toISOString() });
    legacy.read(thread, ids, at);
  }
  await ChatState.updateOne({ userId: user._id, key: thread.key }, { $set: { readAt: at } }, { upsert: true });
  await ownRead(user._id, thread.key);
  return { ok: true };
}
/** The reader's other devices: no badge and no notification any more. */
async function ownRead(userId, key) {
  live.emit(userId, "chat:state", { key, unread: 0 });
  await push.clear({ userId, key });
}
async function serviceRead({ conv, side, at }) {
  const staff = await require("./conversations").orgAudience(conv, { reply: false });
  const user = [{ userId: conv.userId, key: keys.ofService(conv._id, "user") }];
  const org = staff.map((u) => ({ userId: u, key: keys.ofService(conv._id, "org") }));
  for (const r of side === "user" ? org : user) live.emit(r.userId, "chat:receipt", { key: r.key, type: "read", at: new Date(at).toISOString() });
  for (const r of side === "user" ? user : org) await ownRead(r.userId, r.key);
}

/** Marks what this person's phone received. Called when it connects or shows a push. */
async function delivered(userId, { key = null, now = Date.now() } = {}) {
  const Message = require("../../models/messageModel");
  const k = key ? keys.parse(key) : null;
  if (key && !k) throw notFound();
  const at = new Date(now);
  if (!k || k.prefix === "r") {
    const filter = { receiverId: userId, deliveredAt: null, isRead: false, createdAt: { $gte: new Date(now - 30 * 86400000) }, ...(k ? { requestId: k.id } : {}) };
    const rows = await Message.find(filter).select("_id senderId requestId").limit(500).lean();
    if (rows.length) {
      await Message.updateMany({ _id: { $in: rows.map((r) => r._id) } }, { $set: { deliveredAt: at } });
      const groups = new Map();
      for (const r of rows) {
        const g = groups.get(`${r.requestId}`) || { senderId: r.senderId, requestId: String(r.requestId), messageIds: [] };
        g.messageIds.push(String(r._id));
        groups.set(`${r.requestId}`, g);
      }
      for (const g of groups.values()) {
        live.emit(g.senderId, "chat:receipt", { key: keys.ofRequest(g.requestId), type: "delivered", at: at.toISOString() });
        live.emit(g.senderId, "message_delivered", { requestId: g.requestId, messageIds: g.messageIds, deliveredAt: at });
      }
    }
  }
  if (!k || k.prefix === "s") {
    const Conversation = require("../../models/conversationModel");
    const convs = await Conversation.find({ userId, kind: { $in: require("./contexts").KINDS }, userUnread: { $gt: 0 }, ...(k ? { _id: k.id } : {}) }).limit(100).lean();
    for (const c of convs) await require("./conversations").markDelivered(c, "user", now);
  }
  return { ok: true };
}
async function serviceDelivered({ conv, side, at }) {
  // `side` sent the messages that were delivered
  const people = side === "user" ? [{ userId: conv.userId, key: keys.ofService(conv._id, "user") }] : (await require("./conversations").orgAudience(conv, { reply: false })).map((u) => ({ userId: u, key: keys.ofService(conv._id, "org") }));
  for (const r of people) live.emit(r.userId, "chat:receipt", { key: r.key, type: "delivered", at: new Date(at).toISOString() });
}

// ---- pin, mute, archive, clear, delete ------------------------------------------------------

const MUTE_HOURS = { "8h": 8, "1w": 168 };

async function setState(user, key, body = {}, { now = Date.now() } = {}) {
  const thread = await threads.load(user, key);
  const set = {};
  if (typeof body.pinned === "boolean") {
    if (body.pinned) {
      const pins = await ChatState.countDocuments({ userId: user._id, pinnedAt: { $ne: null }, key: { $ne: thread.key } });
      if (pins >= LIMITS.pinsMax) throw fail(409, "PIN_LIMIT", `You can pin up to ${LIMITS.pinsMax} conversations.`);
    }
    set.pinnedAt = body.pinned ? new Date(now) : null;
  }
  if (typeof body.archived === "boolean") {
    set.archivedAt = body.archived ? new Date(now) : null;
    if (body.archived) set.pinnedAt = null;
  }
  if (body.mute !== undefined) {
    if (!body.mute || body.mute === "off") set.mutedUntil = null;
    else if (body.mute === "always") set.mutedUntil = FOREVER;
    else if (MUTE_HOURS[body.mute]) set.mutedUntil = new Date(now + MUTE_HOURS[body.mute] * 3600000);
    else throw fail(400, "BAD_MUTE", "Choose how long to mute.");
  }
  if (!Object.keys(set).length) throw fail(400, "NOTHING", "Nothing to change.");
  const st = await ChatState.findOneAndUpdate({ userId: user._id, key: thread.key }, { $set: set }, { new: true, upsert: true }).lean();
  if (set.mutedUntil) await push.clear({ userId: user._id, key: thread.key });
  const state = stateView(st, now);
  live.emit(user._id, "chat:state", { key: thread.key, state });
  return { state };
}

/**
 * clear: hides every message so far for this person; the conversation stays on the list.
 * remove: also takes it off the list until a newer message arrives. Both can be undone
 * for a minute. The other participant and the stored messages are not affected.
 */
async function clear(user, key, { remove: takeOff = false, undo = false } = {}, { now = Date.now() } = {}) {
  const thread = await threads.load(user, key);
  if (thread.side === "org") throw fail(403, "SHARED_INBOX", "This conversation belongs to your organization's shared inbox.");
  const who = { userId: user._id, key: thread.key };
  const st = (await ChatState.findOne(who).lean()) || {};
  let set;
  if (undo) {
    if (!st.undo || ms(st.undo.until) < now) throw fail(409, "UNDO_TOO_LATE", "This can't be undone any more.");
    set = { clearedAt: st.undo.clearedAt || null, hiddenAt: st.undo.hiddenAt || null, undo: null };
  } else {
    const at = new Date(now);
    set = { clearedAt: at, undo: { clearedAt: st.clearedAt || null, hiddenAt: st.hiddenAt || null, until: new Date(now + LIMITS.UNDO_MS) } };
    if (takeOff) Object.assign(set, { hiddenAt: at, pinnedAt: null, archivedAt: null });
  }
  const saved = await ChatState.findOneAndUpdate(who, { $set: set }, { new: true, upsert: true }).lean();
  if (!undo) await push.clear({ userId: user._id, key: thread.key });
  const unread = thread.access.read ? await unreadOf(thread, user._id, await stateOf(user._id, thread)) : 0;
  live.emit(user._id, "chat:cleared", { key: thread.key, clearedAt: saved.clearedAt, removed: !!takeOff && !undo, undone: !!undo, unread });
  return { state: stateView(saved, now), undoUntil: saved.undo ? saved.undo.until : null };
}

// ---- block and report -----------------------------------------------------------------------

async function setBlock(user, key, blocked) {
  const thread = await threads.load(user, key);
  if (thread.source === "request") {
    if (!thread.other.userId) throw notFound();
    const blocking = require("./blocking");
    await (blocked ? blocking.block(user._id, thread.other.userId) : blocking.unblock(user._id, thread.other.userId));
  } else {
    if (thread.side !== "user") throw fail(403, "NOT_ALLOWED", "Report this person instead. The platform team can act on it.");
    const conversations = require("./conversations");
    await (blocked ? conversations.blockOrganization : conversations.unblockOrganization)(user, String(thread.conv.organizationId));
    for (const r of await thread.recipients()) live.emit(r.userId, "chat:context", { key: r.key });
  }
  if (blocked) await push.clear({ userId: user._id, key: thread.key });
  return { blocked };
}

async function report(user, key, { messageId = null, reason, note = "" } = {}) {
  const thread = await threads.load(user, key);
  if (thread.source === "service") return require("./conversations").report(user, thread.id, { messageId, reason, note }, { as: thread.side });
  return require("./requestReports").report(user, thread, { messageId, reason, note });
}

// ---- photos ----------------------------------------------------------------------------------

async function image(user, key, id) {
  const thread = await threads.load(user, key);
  requireRead(thread);
  const m = await ownMessage(thread, user, id);
  const at = thread.isDeleted(m) ? null : thread.imageDescriptor(m);
  if (!at) throw notFound();
  const buffer = await require("../organizations/documentStorage").getDocumentStorage().read(at);
  return { buffer, mimeType: at.mimeType || "image/jpeg" };
}

// ---- typing ------------------------------------------------------------------------------------

const typingAccess = new Map(); // `${userId}:${key}` -> { at, recipients }
async function typing(userId, key, on, { now = Date.now() } = {}) {
  const cacheKey = `${userId}:${key}`;
  let entry = typingAccess.get(cacheKey);
  // Checked again at least every 5 seconds, so a block or a closed chat stops it in moments.
  if (!entry || now - entry.at > 5000) {
    typingAccess.delete(cacheKey);
    const user = await require("../../models/userMode").findById(userId).select("name profilePicture chatMutedUntil").lean();
    const thread = user ? await threads.load(user, key).catch(() => null) : null;
    if (!thread || !thread.access.write) return false;
    const side = thread.key[0];
    entry = { at: now, name: thread.side === "org" ? user.name || "" : "", recipients: (await thread.recipients()).filter((r) => !same(r.userId, userId) && (thread.source === "request" || r.key[0] !== side)) };
    if (typingAccess.size > 5000) typingAccess.clear();
    typingAccess.set(cacheKey, entry);
  }
  for (const r of entry.recipients) live.emit(r.userId, "chat:typing", { key: r.key, typing: !!on, name: entry.name });
  return true;
}
/** Whether this person may watch a conversation (joining its live room). */
async function canView(userId, key) {
  const user = await require("../../models/userMode").findById(userId).select("name profilePicture chatMutedUntil").lean();
  if (!user) return false;
  const thread = await threads.load(user, key).catch(() => null);
  return !!(thread && thread.access.read);
}

// ---- app versions still using the first chat API -------------------------------------------------

// They listen to these events. Remove once every installed version uses /chats.
const legacyMessage = (thread, m) => {
  const out = { ...m, image: m.image && m.image.storage ? { url: m.image.url, width: m.image.width, height: m.image.height, private: true } : m.image };
  for (const k of ["edits", "deletedFor", "clientId"]) delete out[k];
  return out;
};
const legacy = {
  message: (thread, m) => {
    if (thread.source === "request") live.emit(thread.other.userId, "chat_message", { requestId: thread.id, message: legacyMessage(thread, m), sender: { name: thread.me.name, profilePicture: thread.me.photo } });
  },
  deleted: (thread, m) => {
    if (thread.source === "request") live.emit(thread.other.userId, "chat_message_deleted", { requestId: thread.id, messageId: String(m._id), forEveryone: true });
  },
  reaction: (thread, m) => {
    if (thread.source === "request") live.emit(thread.other.userId, "message_reaction", { requestId: thread.id, messageId: String(m._id), reactions: (m.reactions || []).map((r) => ({ userId: String(r.userId), emoji: r.emoji })) });
  },
  read: (thread, ids, at) => live.emit(thread.other.userId, "messages_marked_read", { requestId: thread.id, messageIds: ids.map(String), readerId: thread.me.userId, readAt: at }),
};
/** A message was sent or changed through the first chat API: update everyone else. */
async function fromFirstApi(event, { user, requestId, message }) {
  const thread = await threads.load(user, keys.ofRequest(requestId)).catch(() => null);
  if (!thread) return;
  if (event === "sent") await announce(thread, message, Date.now());
  else await afterChange(thread, message);
}

module.exports = {
  refreshPreview,
  LIMITS,
  REACTIONS,
  get,
  messages,
  send,
  edit,
  remove,
  react,
  moveLive,
  stopLive,
  read,
  delivered,
  notifications,
  viewLost,
  setState,
  clear,
  setBlock,
  report,
  image,
  typing,
  canView,
  stateView,
  reference,
  serviceMessageSent,
  serviceRead,
  serviceDelivered,
  messageChanged,
  fromFirstApi,
};
