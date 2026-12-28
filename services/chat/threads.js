// The two kinds of conversation behind one interface, so every chat function (history,
// edit, reply, reactions, delete, read marks, notifications) is written once.
//
//  - request: a donor and a seeker about one blood request (messageModel.js). Roles come
//    from the request itself, never from the mode the app is in. The Request Lifecycle
//    decides when chat is open (chatAccess, FD 5.3).
//  - service: a person and an organization (conversations.js), whose access rules it keeps.
//
// A thread is loaded and authorized for one person on every call.
const mongoose = require("mongoose");
const { ApplicationError } = require("../organizations/applications");
const keys = require("./keys");
const sm = require("../requestLifecycle/stateMachine");
const { ENGINE_V2 } = require("../requestLifecycle/statuses");
const { DELETED_NAME, absentPeople } = require("../../utils/deletedAccount");

const same = (a, b) => a != null && b != null && String(a) === String(b);
const oid = (v) => new mongoose.Types.ObjectId(String(v));
const notFound = () => new ApplicationError(404, "NOT_FOUND", "Conversation not found.");

const BLOCK_TEXT = {
  NOT_OPEN: "Chat opens once this request is accepted.",
  PAUSED: "Chat is paused while this request is on hold.",
  ENDED: "This request has ended. You can still read this conversation.",
  BLOCKED_BY_ME: "You blocked this person. Unblock them to send messages.",
  UNAVAILABLE: "You can't message this person.",
  ACCOUNT_DELETED: "This user has deleted their account. You can still view your previous conversation, but you can no longer message or call this user.",
  CHAT_MUTED: "Your chat access is paused for now.",
};

const typeOf = (m) => (m.image && (m.image.url || m.image.publicId) ? "image" : m.location && m.location.latitude != null ? "location" : "text");

// ---- donor and seeker ---------------------------------------------------------------------

/** What the card's lifecycle says about its chat. */
function requestAccess(card) {
  const lc = (card && card.lc) || {};
  const state = card && card.lc ? sm.chatState(lc) : "none";
  if (state === "open") return { read: true, write: true, block: null };
  if (state === "read_only") return { read: true, write: false, block: "ENDED" };
  // Accepted before, on hold now: no chat while the donor is committed elsewhere (D-59)
  if (lc.acceptedAt && !(lc.final && lc.final.status) && sm.isHeld(lc)) return { read: false, write: false, block: "PAUSED" };
  return { read: false, write: false, block: "NOT_OPEN" };
}

const CARD_POPULATE = [
  { path: "donorId", select: "userId fullName bloodType district province location showExactDistance nextAvailableDate", populate: { path: "userId", select: "name profilePicture" } },
  { path: "seekerId", select: "name profilePicture" },
];

/** Someone without an account: no name, photo or id to open, message or call. */
const deletedPerson = (role) => ({ userId: null, name: DELETED_NAME, photo: "", role, deleted: true });

/**
 * The two people of a populated card, as each other sees them. `absent` is what is known
 * of the other person when they can't be loaded any more (utils/deletedAccount.js).
 */
function peopleOf(card, absent = null) {
  const donor = card.donorId || {};
  const du = donor.userId || {};
  const su = card.seekerId || {};
  const gone = !!(absent && absent.deleted);
  return {
    donor: gone && !du._id ? deletedPerson("donor") : { userId: du._id ? String(du._id) : null, name: donor.fullName || du.name || "Donor", photo: du.profilePicture || "", role: "donor" },
    seeker: gone && !su._id ? deletedPerson("seeker") : { userId: su._id ? String(su._id) : null, name: card.seekerName || su.name || "Seeker", photo: su.profilePicture || "", role: "seeker" },
  };
}

const requestBase = {
  source: "request",
  get Model() {
    return require("../../models/messageModel");
  },
  notDeleted: { deletedForEveryone: { $ne: true } },
  tombstone: (at) => ({ deletedForEveryone: true, deletedAt: at }),
  isDeleted: (m) => !!m.deletedForEveryone,
};

function requestThread(card, userId, block = { blocked: false, byMe: false }, absent = null) {
  const people = peopleOf(card, absent);
  const role = same(people.seeker.userId, userId) ? "seeker" : same(people.donor.userId, userId) ? "donor" : null;
  if (!role) throw notFound();
  const me = people[role];
  const other = people[role === "seeker" ? "donor" : "seeker"];
  const access = requestAccess(card);
  // Said before anything else, also when the request had already ended
  if (other.deleted && access.read) Object.assign(access, { write: false, block: "ACCOUNT_DELETED" });
  else if (access.write && (block.blocked || !other.userId)) Object.assign(access, { write: false, block: block.byMe ? "BLOCKED_BY_ME" : "UNAVAILABLE" });
  const id = String(card._id);
  const key = keys.ofRequest(id);
  return {
    ...requestBase,
    kind: "blood_request",
    key,
    id,
    card,
    me,
    other,
    // Still known when the person can't be loaded any more; never sent to the app
    otherId: other.userId || (absent && absent.userId) || null,
    access,
    blocked: block.blocked,
    blockedByMe: block.byMe,
    base: { requestId: card._id },
    incoming: { receiverId: oid(userId) },
    unreadFilter: { receiverId: oid(userId), isRead: false },
    readSet: (at) => ({ isRead: true, readAt: at }),
    canShareLocation: true,
    recipients: async () => [me, other].filter((p) => p.userId).map((p) => ({ userId: p.userId, key })),
    imageDescriptor: (m) => (m.image && m.image.storage ? { ...m.image.storage, mimeType: m.image.mimeType } : null),
    imageUrl: (m) => (m.image && !m.image.storage ? m.image.url : null),
    nameOf: (uid) => (same(uid, me.userId) ? me.name : other.name),
    /** The same conversation as the other person sees it. */
    flip: () => requestThread(card, other.userId, { blocked: block.blocked, byMe: false }),
  };
}

async function loadRequestThread(user, id) {
  const { DonationRequest } = require("../../models/formModel");
  const Block = require("../../models/blockModel");
  const card = await DonationRequest.findOne({ _id: id, engine: ENGINE_V2 }).populate(CARD_POPULATE).lean();
  if (!card) throw notFound();
  let first = requestThread(card, user._id);
  if (first.access.block === "NOT_OPEN") throw new ApplicationError(403, "NOT_OPEN", BLOCK_TEXT.NOT_OPEN);
  if (!first.other.userId) {
    first = requestThread(card, user._id, undefined, (await absentPeople([card._id], user._id)).get(String(card._id)));
    if (first.other.deleted) return first;
  }
  const rows = first.other.userId
    ? await Block.find({ $or: [{ blockerId: user._id, blockedId: first.other.userId }, { blockerId: first.other.userId, blockedId: user._id }] }).lean()
    : [];
  const t = first.other.userId ? requestThread(card, user._id, { blocked: rows.length > 0, byMe: rows.some((r) => same(r.blockerId, user._id)) }) : first;
  if (t.access.write && user.chatMutedUntil && new Date(user.chatMutedUntil) > new Date()) Object.assign(t.access, { write: false, block: "CHAT_MUTED" });
  return t;
}

// ---- person and organization ----------------------------------------------------------------

const serviceBase = {
  source: "service",
  get Model() {
    return require("../../models/conversationMessageModel");
  },
  notDeleted: { withdrawnAt: null },
  tombstone: (at) => ({ withdrawnAt: at }),
  isDeleted: (m) => !!m.withdrawnAt,
};

async function loadServiceThread(user, id, side) {
  const conversations = require("./conversations");
  const { conv, ctx, acc } = await conversations.conversationFor(user, id, { as: side });
  if (acc.side !== side) throw notFound();
  const otherSide = side === "user" ? "org" : "user";
  const User = require("../../models/userMode");
  const requester = side === "org" ? await User.findById(ctx.userId).select("name profilePicture").lean() : user;
  const orgName = ctx.org.tradingName || ctx.org.legalName || "";
  const requesterName = requester ? requester.name || "" : DELETED_NAME;
  return {
    ...serviceBase,
    kind: conv.kind,
    key: keys.ofService(conv._id, side),
    id: String(conv._id),
    conv,
    ctx,
    acc,
    side,
    me: { userId: String(user._id), name: user.name || "", photo: user.profilePicture || "", role: acc.role },
    other:
      side === "user"
        ? { userId: null, name: orgName, photo: "", role: ctx.orgType }
        : { userId: null, name: requesterName, photo: (requester && requester.profilePicture) || "", role: "requester", ...(requester ? {} : { deleted: true }) },
    access: { read: true, write: acc.canWrite, block: acc.writeBlock },
    blocked: acc.writeBlock === "BLOCKED",
    blockedByMe: side === "user" && acc.writeBlock === "BLOCKED",
    base: { conversationId: conv._id },
    incoming: { side: otherSide },
    unreadFilter: { side: otherSide, readAt: null },
    readSet: (at) => ({ readAt: at }),
    canShareLocation: ctx.kind === "ambulance_trip" || side === "org",
    recipients: async () => [
      { userId: String(conv.userId), key: keys.ofService(conv._id, "user") },
      ...(await conversations.orgAudience(conv, { reply: false })).map((u) => ({ userId: String(u), key: keys.ofService(conv._id, "org") })),
    ],
    imageDescriptor: (m) => (m.image ? m.image : null),
    imageUrl: () => null,
    nameOf: () => "",
  };
}

async function load(user, key) {
  const k = keys.parse(key);
  if (!k) throw notFound();
  if (k.prefix === "r") return loadRequestThread(user, k.id);
  return loadServiceThread(user, k.id, k.prefix === "o" ? "org" : "user");
}

module.exports = { load, serviceBase, requestThread, requestAccess, peopleOf, typeOf, notFound, CARD_POPULATE, BLOCK_TEXT, same, oid };
