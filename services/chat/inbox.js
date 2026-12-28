// The chat list: every conversation of one person in one place, newest first, pinned on
// top. One row per blood request (after it was accepted) and one per blood bank request, trip or
// hospital request, each with the role and status it belongs to.
//
// The light facts of all conversations are read with three indexed queries and sorted
// here; names, photos and previews are loaded only for the page that is returned.
const ChatState = require("../../models/chatStateModel");
const { ApplicationError } = require("../organizations/applications");
const { CARDS } = require("../requestLifecycle/queries");
const { requestAccess, peopleOf, typeOf, CARD_POPULATE, same, oid } = require("./threads");
const { stateView, reference } = require("./hub");
const keys = require("./keys");
const live = require("./live");
const { absentPeople } = require("../../utils/deletedAccount");

const MAX = 500; // conversations considered, the most recent ones
const PAGE = 20;
const ms = (d) => (d ? new Date(d).getTime() : 0);
const norm = (s) => String(s || "").normalize("NFKC").toLowerCase().trim();

async function requestEntries(userId, states) {
  const { DonationRequest, Donor } = require("../../models/formModel");
  const ChatDeletion = require("../../models/chatDeletionModel");
  const Message = require("../../models/messageModel");
  const donor = await Donor.findOne({ userId }).select("_id").lean();
  const who = donor ? { $or: [{ seekerId: userId }, { donorId: donor._id }] } : { seekerId: userId };
  const [cards, deletions, unreadRows] = await Promise.all([
    DonationRequest.aggregate([
      { $match: { ...CARDS, ...who, "lc.acceptedAt": { $ne: null } } },
      { $sort: { updatedAt: -1 } },
      { $limit: MAX },
      { $project: { lc: 1, seekerId: 1, donorId: 1, seekerName: 1, requestedBloodType: 1, createdAt: 1 } },
      {
        // The newest message this person can see, from the { requestId, createdAt } index
        $lookup: {
          from: Message.collection.name,
          localField: "_id",
          foreignField: "requestId",
          pipeline: [{ $match: { deletedFor: { $ne: oid(userId) } } }, { $sort: { createdAt: -1, _id: -1 } }, { $limit: 1 }],
          as: "last",
        },
      },
    ]),
    ChatDeletion.find({ userId }).select("otherUserId deletedAt").lean(),
    Message.find({ receiverId: userId, isRead: false, deletedFor: { $ne: userId }, deletedForEveryone: { $ne: true } }).select("requestId createdAt senderId").sort({ createdAt: -1 }).limit(2000).lean(),
  ]);
  const unread = new Map();
  for (const m of unreadRows) {
    const k = String(m.requestId);
    if (!unread.has(k)) unread.set(k, []);
    unread.get(k).push(m);
  }
  // Chats deleted with an earlier app version, per person
  const old = new Map(deletions.map((d) => [String(d.otherUserId), d.deletedAt]));
  const other = new Map();
  if (old.size) {
    const donors = await Donor.find({ _id: { $in: cards.map((c) => c.donorId) } }).select("userId").lean();
    for (const d of donors) other.set(String(d._id), String(d.userId));
  }
  const out = [];
  for (const c of cards) {
    const access = requestAccess(c);
    if (access.block === "NOT_OPEN") continue;
    const key = keys.ofRequest(c._id);
    const st = states.get(key) || {};
    // A deleted donor is found through the messages
    const wrote = c.last[0] ? String(same(c.last[0].senderId, userId) ? c.last[0].receiverId : c.last[0].senderId) : null;
    const oldCut = old.size ? old.get(same(c.seekerId, userId) ? other.get(String(c.donorId)) || wrote : String(c.seekerId)) : null;
    const cleared = Math.max(ms(st.clearedAt), ms(oldCut));
    const hidden = Math.max(ms(st.hiddenAt), ms(oldCut));
    let last = c.last[0] || null;
    const lastSeen = last && ms(last.createdAt) > cleared ? last : null;
    if (hidden && !(last && ms(last.createdAt) > hidden)) continue;
    // Ended without a single message: there is no conversation to show
    if (!last && access.block === "ENDED") continue;
    out.push({ key, source: "request", id: c._id, card: c, st, access, last: lastSeen, at: ms((last || {}).createdAt) || ms(c.lc.acceptedAt), unread: access.read ? (unread.get(String(c._id)) || []).filter((m) => ms(m.createdAt) > cleared).length : 0 });
  }
  return out;
}

async function serviceEntries(userId, states) {
  const Conversation = require("../../models/conversationModel");
  const ConvMessage = require("../../models/conversationMessageModel");
  const rows = await Conversation.find({ userId, kind: { $in: require("./contexts").KINDS }, messageCount: { $gt: 0 } }).sort({ lastMessageAt: -1 }).limit(MAX).lean();
  const out = [];
  for (const c of rows) {
    const key = keys.ofService(c._id, "user");
    const st = states.get(key) || {};
    const at = ms(c.lastMessageAt);
    if (st.hiddenAt && at <= ms(st.hiddenAt)) continue;
    let unread = c.userUnread || 0;
    // Counted again only when part of the conversation was cleared
    if (unread && st.clearedAt) unread = await ConvMessage.countDocuments({ conversationId: c._id, side: "org", readAt: null, withdrawnAt: null, createdAt: { $gt: st.clearedAt } });
    out.push({ key, source: "service", id: c._id, conv: c, st, at, unread });
  }
  return out;
}

async function entries(userId) {
  const states = new Map((await ChatState.find({ userId }).lean()).map((s) => [s.key, s]));
  const [a, b] = await Promise.all([requestEntries(userId, states), serviceEntries(userId, states)]);
  return [...a, ...b];
}

const byOrder = (a, b) => (b.pin ? 1 : 0) - (a.pin ? 1 : 0) || b.at - a.at || (a.key === b.key ? 0 : a.key < b.key ? 1 : -1);
const parseCursor = (raw) => {
  const m = /^([01])_(\d{1,15})_([rso]_[a-f0-9]{24})$/i.exec(String(raw));
  if (!m) throw new ApplicationError(400, "BAD_CURSOR", "Invalid pagination cursor.");
  return { pin: m[1] === "1", at: Number(m[2]), key: m[3] };
};

function preview(m, userId, source) {
  if (!m) return null;
  const deleted = source === "request" ? !!m.deletedForEveryone : !!m.withdrawnAt;
  return {
    id: String(m._id),
    type: deleted ? "deleted" : typeOf(m),
    text: deleted ? "" : [...String(m.text || "")].slice(0, 160).join(""),
    mine: same(m.senderId, userId),
    at: m.createdAt,
    deliveredAt: m.deliveredAt || null,
    readAt: m.readAt || (m.isRead ? m.createdAt : null),
  };
}

async function requestRows(user, list) {
  if (!list.length) return [];
  const { DonationRequest } = require("../../models/formModel");
  const { blockedEitherWay } = require("../../utils/blocks");
  const Block = require("../../models/blockModel");
  const { readPrefs } = require("../../utils/notificationPrefs");
  const User = require("../../models/userMode");
  const [cards, blockedAny, mine] = await Promise.all([
    DonationRequest.find({ _id: { $in: list.map((e) => e.id) } }).populate(CARD_POPULATE).lean(),
    blockedEitherWay(user._id),
    Block.find({ blockerId: user._id }).select("blockedId").lean(),
  ]);
  const byId = new Map(cards.map((c) => [String(c._id), c]));
  const blocked = new Set(blockedAny.map(String));
  const byMe = new Set(mine.map((b) => String(b.blockedId)));
  const people = new Map();
  const place = (e, absent) => {
    const p = peopleOf(byId.get(String(e.id)) || {}, absent);
    people.set(e.key, same(p.seeker.userId, user._id) ? { me: p.seeker, other: p.donor } : { me: p.donor, other: p.seeker });
  };
  for (const e of list) place(e);
  const alone = list.filter((e) => !people.get(e.key).other.userId);
  const absent = await absentPeople(alone.map((e) => e.id), user._id);
  for (const e of alone) place(e, absent.get(String(e.id)));
  const ids = [...new Set([...people.values()].map((p) => p.other.userId).filter((id) => id && !blocked.has(id)))];
  const shares = new Set((await User.find({ _id: { $in: ids } }).select("notificationPrefs").lean()).filter((u) => readPrefs(u).onlineStatus !== false).map((u) => String(u._id)));
  const online = new Map(await Promise.all([...shares].map(async (id) => [id, await live.isConnected(id)])));
  return list.map((e) => {
    const { me, other } = people.get(e.key);
    const lc = e.card.lc;
    const isBlocked = !!other.userId && blocked.has(other.userId);
    const access = other.deleted && e.access.read ? { ...e.access, write: false, block: "ACCOUNT_DELETED" } : e.access.write && (isBlocked || !other.userId) ? { ...e.access, write: false, block: byMe.has(other.userId) ? "BLOCKED_BY_ME" : "UNAVAILABLE" } : e.access;
    return {
      key: e.key,
      kind: "blood_request",
      other: { userId: other.userId, name: other.name, photo: other.photo, role: other.role, online: online.get(other.userId) || false, ...(other.deleted ? { deleted: true } : {}) },
      myRole: me.role,
      reference: reference(lc.parentRequestId || e.id),
      request: { cardId: String(e.id), method: lc.method, bloodGroup: e.card.requestedBloodType, stage: lc.stage || null, holdReasons: lc.holdReasons || [], final: lc.final && lc.final.status ? { status: lc.final.status } : null },
      service: null,
      // While chat is paused its messages are not readable either
      last: e.access.read ? preview(e.last, user._id, "request") : null,
      access,
      call: access.write ? { requestId: String(e.id), userId: other.userId } : null,
    };
  });
}

async function serviceRows(user, list) {
  if (!list.length) return [];
  const Organization = require("../../models/organizationModel");
  const ConvMessage = require("../../models/conversationMessageModel");
  const OrgBlock = require("../../models/organizationBlockModel");
  const { loadContext } = require("./contexts");
  const old = new Set((await require("../bloodBank/oldRecords").ids()).map(String));
  const [orgs, blocks, lasts, ctxs] = await Promise.all([
    Organization.find({ _id: { $in: list.map((e) => e.conv.organizationId) } }).select("tradingName legalName status").lean(),
    OrgBlock.find({ userId: user._id }).select("organizationId").lean(),
    Promise.all(list.map((e) => ConvMessage.findOne({ conversationId: e.id, deletedFor: { $ne: user._id }, ...(e.st.clearedAt ? { createdAt: { $gt: e.st.clearedAt } } : {}) }).sort({ createdAt: -1, _id: -1 }).lean())),
    Promise.all(list.map((e) => loadContext(e.conv.kind, e.conv.refId).catch(() => null))),
  ]);
  const org = new Map(orgs.map((o) => [String(o._id), o]));
  const blocked = new Set(blocks.map((b) => String(b.organizationId)));
  return list.map((e, i) => {
    const o = org.get(String(e.conv.organizationId)) || {};
    const isBlocked = blocked.has(String(e.conv.organizationId));
    return {
      key: e.key,
      kind: e.conv.kind,
      other: { userId: null, name: o.tradingName || o.legalName || "", photo: "", role: e.conv.organizationType, online: false, verified: o.status === "verified" && !old.has(String(o._id)) },
      myRole: "requester",
      reference: reference(e.conv.refId),
      request: null,
      service: { type: e.conv.organizationType, title: e.conv.title, status: ctxs[i] ? ctxs[i].status : null },
      last: preview(lasts[i], user._id, "service"),
      access: { read: true, write: !isBlocked && !e.conv.closedByAdmin, block: isBlocked ? "BLOCKED" : e.conv.closedByAdmin ? "CLOSED_BY_PLATFORM" : null },
      call: null,
    };
  });
}

async function rowsOf(user, list, now) {
  const [a, b] = await Promise.all([requestRows(user, list.filter((e) => e.source === "request")), serviceRows(user, list.filter((e) => e.source === "service"))]);
  const byKey = new Map([...a, ...b].map((r) => [r.key, r]));
  return list.map((e) => ({ ...byKey.get(e.key), at: new Date(e.at).toISOString(), unread: e.unread, state: stateView(e.st, now) }));
}

/** filter: all | unread | archived. `q` searches names, references, blood group and service titles. */
async function list(user, { filter = "all", q = "", cursor = null, limit = PAGE, now = Date.now() } = {}) {
  const n = Math.min(50, Math.max(1, Number(limit) || PAGE));
  const every = (await entries(user._id)).map((e) => ({ ...e, pin: !!e.st.pinnedAt }));
  const archivedCount = every.filter((e) => e.st.archivedAt).length;
  let rows = every.filter((e) => (filter === "archived" ? !!e.st.archivedAt : !e.st.archivedAt));
  if (filter === "unread") rows = rows.filter((e) => e.unread > 0);
  rows.sort(byOrder);
  const needle = norm(q).slice(0, 80);
  if (needle) {
    const views = await rowsOf(user, rows, now);
    const words = needle.replace(/^#/, "").split(/\s+/).filter(Boolean);
    const hit = new Set(views.filter((v) => { const text = norm([v.other.name, v.reference, v.request && v.request.bloodGroup, v.request && v.request.method, v.service && v.service.title].filter(Boolean).join(" ")); return words.every((w) => text.includes(w)); }).map((v) => v.key));
    rows = rows.filter((e) => hit.has(e.key));
  }
  const total = rows.length;
  if (cursor) {
    const c = parseCursor(cursor);
    rows = rows.filter((e) => byOrder(c, e) < 0);
  }
  const page = rows.slice(0, n);
  const last = page[page.length - 1];
  return {
    items: await rowsOf(user, page, now),
    total,
    archivedCount,
    hasMore: rows.length > n,
    nextCursor: rows.length > n && last ? `${last.pin ? 1 : 0}_${last.at}_${last.key}` : null,
  };
}

/** Unread totals for the tab badge, and which conversations are unread (to clear stale notifications). */
async function summary(user) {
  const rows = (await entries(user._id)).filter((e) => e.unread > 0);
  const shown = rows.filter((e) => !e.st.archivedAt);
  return { unreadMessages: shown.reduce((n, e) => n + e.unread, 0), unreadChats: shown.length, unreadKeys: rows.map((e) => e.key) };
}

module.exports = { list, summary };
