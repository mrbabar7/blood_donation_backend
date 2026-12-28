const mongoose = require("mongoose");

// Final lifecycle statuses keep the conversation readable but closed for new
// messages (Request Lifecycle baseline §5.3). The app switches to a read-only view
// on `code`.
const CHAT_READ_ONLY = "CHAT_READ_ONLY";
// One rule for every request (TB-2): the card's stage decides.
const { chatAccess } = require("../services/requestLifecycle/chatAccess");
const { CARDS } = require("../services/requestLifecycle/queries");
const isWritable = (row) => !row.deleted && chatAccess(row).write;
const readOnlyResponse = (res) =>
  res.status(403).json({
    success: false,
    code: CHAT_READ_ONLY,
    message:
      "This conversation has ended. You can still read it, but new messages can't be sent.",
  });
// Gate for anything that changes a conversation (send, react, live location).
// -> true when a response was sent.
const rejectUnlessWritable = (res, { request, deleted }) => {
  const access = chatAccess(request);
  if (access.write && !deleted) return false;
  if (access.read) {
    readOnlyResponse(res);
    return true;
  }
  res.status(403).json({
    success: false,
    message: "Chat unlocks once this request is accepted.",
  });
  return true;
};
// Of the requests two people share, new messages go to the most recently
// updated WRITABLE one. If none is writable the whole thread is read-only.
const pickActiveRow = (rows) => {
  const byRecent = [...rows].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
  const writable = byRecent.find((r) => isWritable(r));
  return { row: writable || byRecent[0], readOnly: !writable };
};
const Message = require("../models/messageModel");
const ChatDeletion = require("../models/chatDeletionModel");
const { DonationRequest, Donor } = require("../models/formModel");
const userModel = require("../models/userMode");
const {
  emitToUser,
  isUserInChatRoomAsync,
  isUserConnectedAsync,
  markMessagesRead,
} = require("../services/socketService");
const { scanAndFlag } = require("../services/chatModerationService");
const { readPrefs } = require("../utils/notificationPrefs");
const { isBlockedBetween } = require("../utils/blocks");
const { DELETED_NAME, absentPeople } = require("../utils/deletedAccount");
const {
  isDataUri,
  saveBase64Image,
  ImageUploadError,
} = require("../utils/imageUpload");
const {
  CONVERSATION_PAGE,
  MESSAGE_PAGE,
  parseLimit,
  decodeCursor,
  olderThanFilter,
  buildMessagePage,
  paginateConversations,
} = require("../utils/chatPagination");

// This is the chat API of app versions before the shared chat (services/chat/hub.js). It
// stays for phones that haven't updated; what happens here is passed on to the shared
// chat, which sends the new events and the notifications.
const TEXT_MAX = 4000;
const validPoint = (l) =>
  l.latitude != null && l.longitude != null && Math.abs(Number(l.latitude)) <= 90 && Math.abs(Number(l.longitude)) <= 180;
/** The two people in the chat, and nobody else, see a live location move. */
const emitLive = (message, payload) => {
  for (const u of [message.senderId, message.receiverId]) emitToUser(u, "chat_location_update", { key: `r_${message.requestId}`, ...payload });
};
async function toSharedChat(event, { user, requestId, message }) {
  try {
    await require("../services/chat/hub").fromFirstApi(event, { user, requestId, message });
  } catch (err) {
    console.error("shared chat update failed:", err.message);
  }
}

const DELETE_FOR_EVERYONE_WINDOW_MS = 60 * 60 * 1000; // 1 hour
// Private photos keep their storage reference on the server only.
const hidePhotoStorage = (m) => {
  if (m && m.image && m.image.storage) m.image = { url: m.image.url, width: m.image.width, height: m.image.height, private: true };
  return m;
};

const serializeMessage = (msg) => {
  const m = msg.toObject ? msg.toObject() : msg;
  if (m.deletedForEveryone) {
    return {
      _id: m._id,
      requestId: m.requestId,
      senderId: m.senderId,
      receiverId: m.receiverId,
      deletedForEveryone: true,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  }
  // Earlier texts are kept for moderation only
  for (const k of ["deletedFor", "edits", "clientId"]) delete m[k];
  return hidePhotoStorage(m);
};

const ALLOWED_REACTIONS = [
  "\u2764\uFE0F",
  "\u{1F44D}",
  "\u{1F62E}",
  "\u{1F622}",
  "\u{1F64F}",
];
const normalizeEmoji = (e) => String(e || "").replace(/\uFE0F/g, "");
const isAllowedReaction = (e) =>
  ALLOWED_REACTIONS.some((a) => normalizeEmoji(a) === normalizeEmoji(e));

const serializeReactions = (reactions) =>
  (reactions || []).map((r) => ({ userId: String(r.userId), emoji: r.emoji }));

const toReplyPreview = (original, fallbackId) => {
  if (!original || original.deletedForEveryone) {
    return {
      messageId: original?._id || fallbackId,
      senderId: original?.senderId,
      deleted: true,
    };
  }
  return {
    messageId: original._id,
    senderId: original.senderId,
    text: (original.text || "").slice(0, 200),
    type: original.image?.url
      ? "image"
      : original.location
        ? "location"
        : "text",
  };
};

// Adds `replyPreview` to every serialized message that has a replyToMessageId,
// using one query for the whole batch. Mutates and returns `items`.
const attachReplyPreviews = async (items) => {
  const ids = [
    ...new Set(
      items
        .filter((m) => m.replyToMessageId)
        .map((m) => String(m.replyToMessageId)),
    ),
  ];
  if (ids.length === 0) return items;
  const originals = await Message.find({ _id: { $in: ids } })
    .select("senderId text image location deletedForEveryone")
    .lean();
  const byId = new Map(originals.map((o) => [String(o._id), o]));
  for (const m of items) {
    if (m.replyToMessageId) {
      m.replyPreview = toReplyPreview(
        byId.get(String(m.replyToMessageId)),
        m.replyToMessageId,
      );
    }
  }
  return items;
};

const resolveParticipants = async (requestId, currentUserId) => {
  const request = await DonationRequest.findById(requestId)
    .populate({
      path: "donorId",
      populate: { path: "userId", select: "name profilePicture" },
    })
    .populate("seekerId", "name profilePicture")
    .lean();
  if (!request) return null;

  const donorUserId = request.donorId?.userId?._id?.toString();
  const seekerUserId = request.seekerId?._id?.toString();
  const me = currentUserId.toString();

  if (me !== donorUserId && me !== seekerUserId) return null;

  const meIsSeeker = me === seekerUserId;
  const otherUserId = meIsSeeker ? donorUserId : seekerUserId;
  // No account or no donor profile any more: the messages still say who it was
  const absent = otherUserId ? null : (await absentPeople([request._id], me)).get(String(request._id));
  if (absent?.deleted) return { request, otherUserId: absent.userId, otherName: DELETED_NAME, otherProfilePicture: "", deleted: true };

  return {
    request,
    otherUserId: otherUserId || absent?.userId,
    otherName: meIsSeeker
      ? request.donorId?.fullName || request.donorId?.userId?.name || "Donor"
      : request.seekerName || request.seekerId?.name || "Seeker",
    // The OTHER participant's photo (canonical User.profilePicture) so the
    // chat header can show their avatar. "" -> client falls back to initials.
    otherProfilePicture: meIsSeeker
      ? request.donorId?.userId?.profilePicture || ""
      : request.seekerId?.profilePicture || "",
  };
};

// Peer presence for the chat header ("Online" / "Offline"). Best-effort: a
// lookup failure just omits the fields and the client shows "Offline".
const getPeerPresence = async (otherUserId) => {
  try {
    if (!otherUserId) return {};
    const peer = await userModel
      .findById(otherUserId)
      .select("lastSeen notificationPrefs")
      .lean();
    if (!peer || readPrefs(peer).onlineStatus === false) return {};
    return {
      // Only a live connection counts: a stored flag can be left over from a crash.
      otherIsOnline: await isUserConnectedAsync(otherUserId),
      otherLastSeen: peer.lastSeen,
    };
  } catch (e) {
    return {};
  }
};

const getDeletionCutoff = async (userId, otherUserId) => {
  const rec = await ChatDeletion.findOne({ userId, otherUserId }).lean();
  return rec?.deletedAt || null;
};

// ---- History, one page at a time ---------------------------------
// Newest-first window of a thread, filtered in the database (so every page is
// full): the viewer's "delete chat for me" cutoff, messages they deleted just
// for themselves, and — for older pages — everything at/after `before`.
// Returns { items (chronological, serialized), hasMore, nextCursor }.
const fetchMessagePage = async ({ requestIds, userId, cutoff, before, limit }) => {
  const filter = { requestId: { $in: requestIds }, deletedFor: { $ne: userId } };
  const and = [];
  if (cutoff) and.push({ createdAt: { $gt: cutoff } });
  if (before)
    and.push(
      olderThanFilter(before, (id) => new mongoose.Types.ObjectId(id)),
    );
  if (and.length) filter.$and = and;

  const rows = await Message.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .lean();
  const { items, hasMore, nextCursor } = buildMessagePage(rows, limit);
  const payload = items
    .map(serializeMessage);
  await attachReplyPreviews(payload);
  return { items: payload, hasMore, nextCursor };
};

// Parses ?before=. Returns { error } for a malformed cursor, { before: null }
// when absent.
const parseBefore = (raw) => {
  if (raw === undefined || raw === null || raw === "") return { before: null };
  const before = decodeCursor(String(raw));
  return before ? { before } : { error: "Invalid pagination cursor." };
};

exports.getMessages = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { requestId } = req.params;

    const ctx = await resolveParticipants(requestId, userId);
    if (!ctx) {
      return res
        .status(403)
        .json({
          success: false,
          message: "You are not part of this conversation.",
        });
    }
    if (!chatAccess(ctx.request).read) {
      return res
        .status(403)
        .json({
          success: false,
          message: "Chat unlocks once this request is accepted.",
        });
    }
    if (await isBlockedBetween(userId, ctx.otherUserId)) {
      return res
        .status(403)
        .json({ success: false, message: "This conversation is unavailable." });
    }

    const pageLimit = parseLimit(req.query.limit, MESSAGE_PAGE) || MESSAGE_PAGE.fallback;
    const parsed = parseBefore(req.query.before);
    if (parsed.error) {
      return res.status(400).json({ success: false, message: parsed.error });
    }
    const { before } = parsed;

    // One conversation per person: the messages of every request the two people share.
    // The opened request is readable (checked above), so it is always among them.
    const rows = await getRequestRows(userId.toString());
    const shared = rows.filter(
      (row) => row.otherUserId.toString() === String(ctx.otherUserId),
    );
    // Nobody wrote before the other person's account or donor profile went away
    if (!shared.length) shared.push({ requestId: ctx.request._id, deleted: true });
    const requestIds = shared.map((r) => r.requestId);
    const active = pickActiveRow(shared);

    const [cutoff, presence] = await Promise.all([
      getDeletionCutoff(userId, ctx.otherUserId),
      before ? Promise.resolve({}) : getPeerPresence(ctx.otherUserId),
    ]);
    const page = await fetchMessagePage({
      requestIds,
      userId,
      cutoff,
      before,
      limit: pageLimit,
    });

    // Opening the thread marks it read and tells the senders; older pages don't.
    if (!before) await markMessagesRead({ readerId: userId.toString(), requestIds });

    return res.status(200).json({
      success: true,
      messages: page.items,
      pagination: {
        limit: pageLimit,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      },
      otherUserId: ctx.otherUserId,
      otherName: ctx.otherName,
      otherProfilePicture: ctx.otherProfilePicture,
      requestIds,
      activeRequestId: active.row.requestId,
      readOnly: active.readOnly,
      ...presence,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.sendMessage = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { requestId } = req.params;
    const { text, location, image, replyToMessageId } = req.body;

    if (!text && !location && !image) {
      return res
        .status(400)
        .json({ success: false, message: "Message can't be empty." });
    }
    if (text && (typeof text !== "string" || text.length > TEXT_MAX)) {
      return res.status(400).json({ success: false, message: `Messages can be up to ${TEXT_MAX} characters.` });
    }
    if (location && !validPoint(location)) {
      return res.status(400).json({ success: false, message: "That location isn't valid." });
    }

    const ctx = await resolveParticipants(requestId, userId);
    if (!ctx) {
      return res
        .status(403)
        .json({
          success: false,
          message: "You are not part of this conversation.",
        });
    }
    if (rejectUnlessWritable(res, ctx)) return;
    if (await isBlockedBetween(userId, ctx.otherUserId)) {
      return res
        .status(403)
        .json({ success: false, message: "You can't message this user." });
    }
    let locationPayload = location || undefined;
    if (location?.isLive) {
      const durationMinutes = Math.min(
        Math.max(Number(location.durationMinutes) || 15, 1),
        480,
      );
      locationPayload = {
        label: location.label,
        latitude: location.latitude,
        longitude: location.longitude,
        isLive: true,
        expiresAt: new Date(Date.now() + durationMinutes * 60 * 1000),
      };
    }
    let imagePayload;
    if (image) {
      if (!isDataUri(image.dataUri || image)) {
        return res
          .status(400)
          .json({
            success: false,
            message: "Invalid image data. Please choose the photo again.",
          });
      }
      try {
        // New photos are private: stored as authenticated files and served only to
        // the two people in this request (services/chatImages.js).
        const stored = await require("../services/chatImages").savePrivateChatImage(image.dataUri || image, requestId);
        imagePayload = {
          ...stored,
          width: Number(image.width) || undefined,
          height: Number(image.height) || undefined,
        };
      } catch (err) {
        if (err instanceof ImageUploadError) {
          return res
            .status(err.status || 400)
            .json({ success: false, message: err.message });
        }
        throw err;
      }
    }

    let replyTarget = null;
    if (replyToMessageId) {
      if (!mongoose.isValidObjectId(replyToMessageId)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid message to reply to." });
      }
      replyTarget = await Message.findById(replyToMessageId).select(
        "senderId receiverId deletedForEveryone",
      );
      const pair = [String(userId), String(ctx.otherUserId)];
      if (
        !replyTarget ||
        replyTarget.deletedForEveryone ||
        !pair.includes(String(replyTarget.senderId)) ||
        !pair.includes(String(replyTarget.receiverId))
      ) {
        return res
          .status(400)
          .json({
            success: false,
            message: "The message you're replying to is no longer available.",
          });
      }
    }

    // Chat restriction set by staff or the auto-moderator (admin dashboard > Chat monitor).
    if (req.user && req.user.chatMutedUntil && new Date(req.user.chatMutedUntil) > new Date()) {
      return res.status(403).json({
        success: false,
        code: "CHAT_RESTRICTED",
        message: "Your chat access is temporarily restricted because messages were sent outside the emergency purpose. Contact support if you think this is a mistake.",
        until: req.user.chatMutedUntil,
      });
    }

    const recipientInRoom = await isUserInChatRoomAsync(ctx.otherUserId, requestId);
    const recipientOnline = recipientInRoom || (await isUserConnectedAsync(ctx.otherUserId));
    const sentAt = new Date();

    const message = await Message.create({
      requestId,
      senderId: userId,
      receiverId: ctx.otherUserId,
      text: text || "",
      location: locationPayload,
      image: imagePayload,
      replyToMessageId: replyTarget ? replyTarget._id : undefined,
      deliveredAt: recipientOnline ? sentAt : undefined,
      isRead: recipientInRoom,
      readAt: recipientInRoom ? sentAt : undefined,
    });

    const messageOut = serializeMessage(message);
    await attachReplyPreviews([messageOut]);

    // The sender as the RECIPIENT sees them — the same naming/photo rules the
    // Chats list and thread header use (see resolveParticipants) — so the
    // recipient's foreground banner can show name + avatar straight from this
    // event instead of making a second request. Purely additive: clients that
    // don't read `sender` are unaffected.
    const recipientIsDonor =
      String(ctx.otherUserId) === String(ctx.request.donorId?.userId?._id);
    const sender = recipientIsDonor
      ? {
          name:
            ctx.request.seekerName || ctx.request.seekerId?.name || "Seeker",
          profilePicture: ctx.request.seekerId?.profilePicture || "",
        }
      : {
          name:
            ctx.request.donorId?.fullName ||
            ctx.request.donorId?.userId?.name ||
            "Donor",
          profilePicture: ctx.request.donorId?.userId?.profilePicture || "",
        };

    emitToUser(ctx.otherUserId, "chat_message", {
      requestId,
      message: messageOut,
      sender,
    });

    // Reply to the sender NOW. The push below talks to Expo/FCM over the
    // network (hundreds of ms, occasionally seconds) and used to sit in front
    // of this response, so every "send" waited on a third party before the
    // sender's bubble could confirm. The message is already saved and has
    // already been delivered over the socket; the push is a background
    // courtesy for an offline recipient and has its own error handling.
    res.status(201).json({ success: true, message: messageOut });

    // Automatic emergency-use watchdog: runs after the message is saved and delivered; never blocks sending.
    scanAndFlag({ message, senderId: userId, receiverId: ctx.otherUserId, requestId });

    // Everyone on the shared chat, and the recipient's notification
    await toSharedChat("sent", { user: req.user, requestId, message: message.toObject() });
  } catch (error) {
    // The response may already have gone out (push work runs after it).
    if (res.headersSent) return;
    res.status(500).json({ success: false, message: error.message });
  }
};

const getRequestRows = async (userId) => {
  // Seeker-side requests and the donor-profile lookup don't depend on each
  // other, so fetch them together; .lean() skips document hydration (only
  // plain field reads happen below).
  const [asSeeker, donorDoc] = await Promise.all([
    DonationRequest.find({ ...CARDS, seekerId: userId })
      .populate({
        path: "donorId",
        populate: { path: "userId", select: "name profilePicture" },
      })
      .lean(),
    Donor.findOne({ userId }).select("_id").lean(),
  ]);
  const asDonor = donorDoc
    ? await DonationRequest.find({ ...CARDS, donorId: donorDoc._id })
          .populate("seekerId", "name profilePicture")
        .lean()
    : [];

  const rows = [
    ...asSeeker.map((r) => ({
      requestId: r._id,
      otherUserId: r.donorId?.userId?._id,
      otherName: r.donorId?.fullName || r.donorId?.userId?.name || "Donor",
      otherProfilePicture: r.donorId?.userId?.profilePicture || "",
      lc: r.lc,
      updatedAt: r.updatedAt,
    })),
    ...asDonor.map((r) => ({
      requestId: r._id,
      otherUserId: r.seekerId?._id,
      otherName: r.seekerName || r.seekerId?.name || "Seeker",
      otherProfilePicture: r.seekerId?.profilePicture || "",
      lc: r.lc,
      updatedAt: r.updatedAt,
    })),
  ].filter((row) => chatAccess(row).read);

  // The other person deleted their account or donor profile: the conversation stays, and
  // the messages still say who it was with. Without messages there is nothing to show.
  const absent = await absentPeople(rows.filter((row) => !row.otherUserId).map((row) => row.requestId), userId);
  for (const row of rows) {
    if (row.otherUserId) continue;
    const who = absent.get(String(row.requestId)) || {};
    row.otherUserId = who.userId;
    if (who.deleted) Object.assign(row, { otherName: DELETED_NAME, otherProfilePicture: "", deleted: true });
  }
  return rows.filter((row) => row.otherUserId);
};

// One Chats-list row for the conversation with `otherUserId` (all shared
// requests in `group`): last visible message, unread count, tick state.
// Returns null when the user deleted the chat and nothing newer exists.
const buildConversationRow = async (userId, otherUserId, group, cutoff) => {
  const requestIds = group.map((r) => r.requestId);
  const messageFilter = { requestId: { $in: requestIds } };
  if (cutoff) messageFilter.createdAt = { $gt: cutoff };
  // A message this user deleted just for themselves must not keep
  // surfacing as their inbox preview.
  messageFilter.deletedFor = { $ne: userId };

  const [lastMessage, unreadCount] = await Promise.all([
    Message.findOne(messageFilter)
      .sort({
        createdAt: -1,
      })
      .lean(),
    Message.countDocuments({
      ...messageFilter,
      receiverId: userId,
      isRead: false,
    }),
  ]);
  // The most recently updated WRITABLE request stands in for the group (else
  // the most recent one) — it's what the "Chats" list navigates to / sends
  // new messages through.
  const { row: activeRow, readOnly } = pickActiveRow(group);

  if (cutoff && !lastMessage) return null;
  // Ended (read-only) and never used: nothing to show in the Chats list.
  if (readOnly && !lastMessage) return null;

  return {
    requestId: activeRow.requestId,
    otherUserId,
    otherName: activeRow.otherName,
    otherProfilePicture: activeRow.otherProfilePicture || "",
    readOnly,
    lastMessage: lastMessage?.deletedForEveryone
      ? "🚫 This message was deleted"
      : lastMessage?.image
        ? lastMessage.text
          ? `📷 ${lastMessage.text}`
          : "📷 Photo"
        : lastMessage?.text ||
          (lastMessage?.location ? "📍 Shared a location" : ""),
    lastMessageAt: lastMessage?.createdAt || activeRow.updatedAt,
    unreadCount,
    // Lets the Chats list draw the same sent/delivered/read ticks as
    // the thread when the last message is our own.
    lastMessageSenderId: lastMessage ? String(lastMessage.senderId) : undefined,
    lastMessageIsRead: lastMessage ? !!lastMessage.isRead : undefined,
    lastMessageDeliveredAt: lastMessage?.deliveredAt,
  };
};

// Paginated Chats list (?limit=N[&cursor=...]). Ranking needs only each
// conversation's newest visible message time, which ONE aggregation over this
// user's threads provides; the heavier per-row work (preview, unread count)
// then runs for just the requested page instead of for every conversation.
const getConversationsPage = async ({
  userId,
  rows,
  byOtherUser,
  cutoffByOther,
  limit,
  cursor,
}) => {
  const requestIds = rows.map((r) => r.requestId);
  const newestByRequest = new Map();
  if (requestIds.length > 0) {
    const grouped = await Message.aggregate([
      {
        $match: {
          requestId: { $in: requestIds },
          deletedFor: { $ne: new mongoose.Types.ObjectId(userId) },
        },
      },
      { $group: { _id: "$requestId", newest: { $max: "$createdAt" } } },
    ]);
    for (const g of grouped)
      newestByRequest.set(String(g._id), new Date(g.newest).getTime());
  }

  const summaries = [];
  for (const [otherUserId, group] of byOtherUser.entries()) {
    const cutoff = cutoffByOther.get(String(otherUserId)) || null;
    let newest = null;
    for (const r of group) {
      const ms = newestByRequest.get(String(r.requestId));
      if (ms !== undefined && (newest === null || ms > newest)) newest = ms;
    }
    // Same visibility rule as buildConversationRow: after "delete chat", the
    // conversation only reappears once something newer than the cutoff exists.
    if (cutoff && (newest === null || newest <= new Date(cutoff).getTime()))
      continue;
    // A conversation that ended (read-only) without a single message has no
    // history to show: keep it out of the Chats list.
    if (newest === null && pickActiveRow(group).readOnly) continue;
    const activeRow = [...group].sort(
      (a, b) =>
        new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    )[0];
    summaries.push({
      otherUserId: String(otherUserId),
      ms: newest !== null ? newest : new Date(activeRow.updatedAt).getTime() || 0,
    });
  }

  const { page, hasMore, nextCursor } = paginateConversations(summaries, {
    limit,
    cursor,
  });
  const groupsByKey = new Map(
    Array.from(byOtherUser.entries()).map(([k, g]) => [String(k).toLowerCase(), [k, g]]),
  );
  const built = await Promise.all(
    page.map((s) => {
      const [key, group] = groupsByKey.get(s.otherUserId);
      return buildConversationRow(
        userId,
        key,
        group,
        cutoffByOther.get(String(key)) || null,
      );
    }),
  );
  return { conversations: built.filter(Boolean), hasMore, nextCursor };
};

exports.getConversations = async (req, res) => {
  try {
    const userId = (req.user.id || req.user._id).toString();

    const rows = await getRequestRows(userId);

    const byOtherUser = new Map();
    for (const row of rows) {
      const key = row.otherUserId.toString();
      if (!byOtherUser.has(key)) byOtherUser.set(key, []);
      byOtherUser.get(key).push(row);
    }

    // One query for all of this user's "deleted chat" cutoffs instead of one
    // per conversation (this endpoint also backs the tab-bar unread badge, so
    // it is hit constantly).
    const deletions = await ChatDeletion.find({ userId })
      .select("otherUserId deletedAt")
      .lean();
    const cutoffByOther = new Map(
      deletions.map((d) => [String(d.otherUserId), d.deletedAt]),
    );

    // Paginated mode is opt-in: the tab-bar badge and the message banner call
    // this endpoint WITHOUT a limit and still receive every conversation.
    const pageLimit = parseLimit(req.query.limit, CONVERSATION_PAGE);
    if (pageLimit !== null) {
      let cursor = null;
      if (req.query.cursor !== undefined && req.query.cursor !== "") {
        cursor = decodeCursor(String(req.query.cursor));
        if (!cursor) {
          return res
            .status(400)
            .json({ success: false, message: "Invalid pagination cursor." });
        }
      }
      const result = await getConversationsPage({
        userId,
        rows,
        byOtherUser,
        cutoffByOther,
        limit: pageLimit,
        cursor,
      });
      return res.status(200).json({
        success: true,
        conversations: result.conversations,
        pagination: {
          limit: pageLimit,
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
        },
      });
    }

    const conversations = await Promise.all(
      Array.from(byOtherUser.entries()).map(([otherUserId, group]) =>
        buildConversationRow(
          userId,
          otherUserId,
          group,
          cutoffByOther.get(String(otherUserId)) || null,
        ),
      ),
    );

    const visibleConversations = conversations.filter(Boolean);
    visibleConversations.sort(
      (a, b) =>
        new Date(b.lastMessageAt).getTime() -
        new Date(a.lastMessageAt).getTime(),
    );

    res
      .status(200)
      .json({ success: true, conversations: visibleConversations });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateLiveLocation = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { requestId, messageId } = req.params;
    const { latitude, longitude } = req.body;

    if (!validPoint({ latitude, longitude })) {
      return res
        .status(400)
        .json({
          success: false,
          message: "latitude and longitude are required.",
        });
    }

    const ctx = await resolveParticipants(requestId, userId);
    if (!ctx) {
      return res
        .status(403)
        .json({
          success: false,
          message: "You are not part of this conversation.",
        });
    }

    if (rejectUnlessWritable(res, ctx)) return;
    if (await isBlockedBetween(userId, ctx.otherUserId)) {
      return res.status(403).json({ success: false, message: "This conversation is unavailable." });
    }

    const message = await Message.findOne({
      _id: messageId,
      requestId,
      senderId: userId,
    });
    if (!message || !message.location?.isLive) {
      return res
        .status(404)
        .json({ success: false, message: "No active live share found." });
    }
    if (
      message.location.expiresAt &&
      message.location.expiresAt.getTime() <= Date.now()
    ) {
      return res
        .status(410)
        .json({ success: false, message: "This live share has expired." });
    }

    message.location.latitude = latitude;
    message.location.longitude = longitude;
    await message.save();

    emitLive(message, {
      requestId,
      messageId: message._id,
      latitude,
      longitude,
      isLive: true,
      expiresAt: message.location.expiresAt,
    });

    res.status(200).json({ success: true, message: serializeMessage(message) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /chat/:requestId/messages/:messageId/stop-location — sender ends a
// live share early (the "Stop sharing" button). Auto-expiry via expiresAt
// handles the rest of the cases, so this just needs to flip isLive off and
// tell anyone watching right now.
exports.stopLiveLocation = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { requestId, messageId } = req.params;

    const message = await Message.findOne({
      _id: messageId,
      requestId,
      senderId: userId,
    });
    if (!message || !message.location?.isLive) {
      return res
        .status(404)
        .json({ success: false, message: "No active live share found." });
    }

    message.location.isLive = false;
    await message.save();

    emitLive(message, {
      requestId,
      messageId: message._id,
      latitude: message.location.latitude,
      longitude: message.location.longitude,
      isLive: false,
      expiresAt: message.location.expiresAt,
    });

    res.status(200).json({ success: true, message: serializeMessage(message) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteConversation = async (req, res) => {
  try {
    const userId = (req.user.id || req.user._id).toString();
    const { otherUserId } = req.params;

    const rows = await getRequestRows(userId);
    const shared = rows.filter(
      (row) => row.otherUserId.toString() === otherUserId,
    );
    if (shared.length === 0) {
      return res
        .status(403)
        .json({
          success: false,
          message: "You are not part of this conversation.",
        });
    }

    // Hides the conversation for this person only (a per-user cutoff). The other
    // participant's copy is untouched.
    await ChatDeletion.findOneAndUpdate(
      { userId, otherUserId },
      { deletedAt: new Date() },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteMessage = async (req, res) => {
  try {
    const userId = (req.user.id || req.user._id).toString();
    const { requestId, messageId } = req.params;
    const forEveryone = !!req.body?.forEveryone;

    const ctx = await resolveParticipants(requestId, userId);
    if (!ctx) {
      return res
        .status(403)
        .json({
          success: false,
          message: "You are not part of this conversation.",
        });
    }

    const message = await Message.findOne({ _id: messageId, requestId });
    if (!message) {
      return res
        .status(404)
        .json({ success: false, message: "Message not found." });
    }

    if (!forEveryone) {
      if (!message.deletedFor.some((id) => id.toString() === userId)) {
        message.deletedFor.push(userId);
        await message.save();
      }
      return res
        .status(200)
        .json({ success: true, forEveryone: false, messageId });
    }

    // --- delete for everyone ---
    if (message.senderId.toString() !== userId) {
      return res
        .status(403)
        .json({
          success: false,
          message: "You can only delete your own messages for everyone.",
        });
    }
    if (message.deletedForEveryone) {
      return res
        .status(200)
        .json({ success: true, forEveryone: true, messageId });
    }
    if (
      Date.now() - new Date(message.createdAt).getTime() >
      DELETE_FOR_EVERYONE_WINDOW_MS
    ) {
      return res.status(400).json({
        success: false,
        message:
          "This message is too old to delete for everyone. You can still delete it for yourself.",
      });
    }

    // The message becomes a tombstone. Its content is KEPT in the database for reports and
    // moderation; serializeMessage() never sends it to either participant.
    if (message.location?.isLive) message.location.isLive = false;
    message.deletedForEveryone = true;
    message.deletedAt = new Date();
    await message.save();

    // Live update on the other device, so the tombstone appears immediately
    // rather than on their next refresh.
    emitToUser(ctx.otherUserId, "chat_message_deleted", {
      requestId,
      messageId,
      forEveryone: true,
    });

    res.status(200).json({ success: true, forEveryone: true, messageId });
    await toSharedChat("changed", { user: req.user, requestId, message: message.toObject() });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /chat/:requestId/mark-read — call when opening a thread so the Chats
// tab's unread badge clears.
exports.markThreadRead = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { requestId } = req.params;
    await markMessagesRead({ readerId: userId, requestIds: [requestId] });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.reactToMessage = async (req, res) => {
  try {
    const userId = (req.user.id || req.user._id).toString();
    const { requestId, messageId } = req.params;
    const emoji = req.body?.emoji ? String(req.body.emoji) : "";

    if (emoji && !isAllowedReaction(emoji)) {
      return res
        .status(400)
        .json({ success: false, message: "That reaction isn't supported." });
    }

    const ctx = await resolveParticipants(requestId, userId);
    if (!ctx) {
      return res
        .status(403)
        .json({
          success: false,
          message: "You are not part of this conversation.",
        });
    }
    if (rejectUnlessWritable(res, ctx)) return;
    if (await isBlockedBetween(userId, ctx.otherUserId)) {
      return res.status(403).json({ success: false, message: "This conversation is unavailable." });
    }

    const message = await Message.findOne({ _id: messageId, requestId }).select(
      "reactions deletedForEveryone",
    );
    if (!message) {
      return res
        .status(404)
        .json({ success: false, message: "Message not found." });
    }
    if (message.deletedForEveryone) {
      return res
        .status(400)
        .json({
          success: false,
          message: "You can't react to a deleted message.",
        });
    }

    const existing = (message.reactions || []).find(
      (r) => String(r.userId) === userId,
    );
    const removeOnly =
      !emoji ||
      (existing && normalizeEmoji(existing.emoji) === normalizeEmoji(emoji));

    // Atomic pull/push (not a read-modify-save of the whole array) so two
    // people reacting at the same instant can't overwrite each other.
    await Message.updateOne(
      { _id: messageId },
      { $pull: { reactions: { userId } } },
    );
    if (!removeOnly) {
      await Message.updateOne(
        { _id: messageId },
        { $push: { reactions: { userId, emoji } } },
      );
    }

    const fresh = await Message.findById(messageId).lean();
    const payload = {
      requestId: String(requestId),
      messageId: String(messageId),
      reactions: serializeReactions(fresh?.reactions),
    };

    emitToUser(ctx.otherUserId, "message_reaction", payload);
    emitToUser(userId, "message_reaction", payload);

    res.status(200).json({ success: true, ...payload });
    await toSharedChat("changed", { user: req.user, requestId, message: fresh });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
