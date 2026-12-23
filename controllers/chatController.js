const mongoose = require("mongoose");
const { CHAT_READABLE_STATUSES } = require("../services/donationLifecycle/constants");

// Final lifecycle statuses keep the conversation readable but closed for new
// messages (Request Lifecycle baseline §5.3). Old app builds show `message`;
// new builds switch to a read-only view on `code`.
const CHAT_READ_ONLY = "CHAT_READ_ONLY";
// One rule for both engines (TB-2): legacy status lists, or the new card's stage.
const { chatAccess } = require("../services/requestLifecycle/chatAccess");
const isWritable = (row) => chatAccess(row).write;
const readOnlyResponse = (res) =>
  res.status(403).json({
    success: false,
    code: CHAT_READ_ONLY,
    message:
      "This conversation has ended. You can still read it, but new messages can't be sent.",
  });
// Gate for anything that changes a conversation (send, react, live location).
// -> true when a response was sent.
const rejectUnlessWritable = (res, request) => {
  const access = chatAccess(request);
  if (access.write) return false;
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
  emitToRoom,
  sendPushNotification,
  isUserInChatRoomAsync,
  isUserConnectedAsync,
  markMessagesRead,
} = require("../services/socketService");
const { sendChatPush } = require("../services/chatPushService");
const { scanAndFlag } = require("../services/chatModerationService");
const { chatPushAllowed } = require("../utils/notificationPrefs");
const { isBlockedBetween } = require("../utils/blocks");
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

const DELETE_FOR_EVERYONE_WINDOW_MS = 60 * 60 * 1000; // 1 hour
// Private photos keep their storage reference on the server only.
const hidePhotoStorage = (m) => {
  if (m && m.image && m.image.storage) m.image = { url: m.image.url, width: m.image.width, height: m.image.height, private: true };
  return m;
};

const serializeMessage = (msg, viewerId) => {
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
  delete m.deletedFor;
  return hidePhotoStorage(m);
};

// Messages are now read with .lean() (plain objects — no per-document Mongoose
// hydration, which is real CPU on a 500-1000 message thread). A hydrated doc
// fills schema defaults for fields missing on OLD documents; lean doesn't, so
// re-apply the same defaults to keep the API response shape identical.
const withMessageDefaults = (m) => {
  if (m.reactions === undefined) m.reactions = [];
  if (m.deletedFor === undefined) m.deletedFor = [];
  if (m.isRead === undefined) m.isRead = false;
  if (m.deletedForEveryone === undefined) m.deletedForEveryone = false;
  return m;
};

const visibleToViewer = (msg, viewerId) =>
  !(msg.deletedFor || []).some((id) => id.toString() === viewerId.toString());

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

  return {
    request,
    otherUserId: meIsSeeker ? donorUserId : seekerUserId,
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
      .select("isOnline lastSeen")
      .lean();
    if (!peer) return {};
    return {
      otherIsOnline: !!peer.isOnline || (await isUserConnectedAsync(otherUserId)),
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

// ---- Paginated history (opt-in via ?limit=) ---------------------------------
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
    .map(withMessageDefaults)
    .map((m) => serializeMessage(m, userId));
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
    let readOnly = !isWritable(ctx.request);

    // Paginated mode (?limit=N[&before=cursor][&merged=1]). Without `limit`
    // everything below behaves exactly as before.
    const pageLimit = parseLimit(req.query.limit, MESSAGE_PAGE);
    if (pageLimit !== null) {
      const parsed = parseBefore(req.query.before);
      if (parsed.error) {
        return res.status(400).json({ success: false, message: parsed.error });
      }
      const { before } = parsed;

      // merged=1: serve the whole thread with this person (every accepted /
      // completed request you share) in the same call — what the chat screen
      // used to assemble from getMessages + getUserMessages sequentially.
      let requestIds = [requestId];
      let activeRequestId = requestId;
      if (String(req.query.merged) === "1") {
        const rows = await getRequestRows(userId.toString());
        const shared = rows.filter(
          (row) => row.otherUserId.toString() === String(ctx.otherUserId),
        );
        if (shared.length > 0) {
          requestIds = shared.map((r) => r.requestId);
          const active = pickActiveRow(shared);
          activeRequestId = active.row.requestId;
          readOnly = active.readOnly;
        }
      }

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

      // Same side effect getUserMessages always had when the thread was
      // opened: everything addressed to this user becomes read (and the
      // senders are told live). Only for the first page, never for older ones.
      if (!before && String(req.query.merged) === "1") {
        await markMessagesRead({
          readerId: userId.toString(),
          requestIds,
        });
      }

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
        activeRequestId,
        readOnly,
        chatDeletedAt: ctx.request.chatDeletedAt,
        chatDeletedReason: ctx.request.chatDeletedReason,
        ...presence,
      });
    }

    // Independent lookups run together instead of one after another.
    const [rawMessages, cutoff, presence] = await Promise.all([
      Message.find({ requestId }).sort({ createdAt: 1 }).limit(500).lean(),
      getDeletionCutoff(userId, ctx.otherUserId),
      getPeerPresence(ctx.otherUserId),
    ]);
    let messages = rawMessages.map(withMessageDefaults);
    if (cutoff) {
      messages = messages.filter((m) => m.createdAt > cutoff);
    }

    // Hide anything this user deleted just for themselves, and strip the
    // content of anything deleted for everyone.
    const payload = messages
      .filter((m) => visibleToViewer(m, userId))
      .map((m) => serializeMessage(m, userId));

    await attachReplyPreviews(payload);

    res.status(200).json({
      success: true,
      messages: payload,
      otherUserId: ctx.otherUserId,
      otherName: ctx.otherName,
      otherProfilePicture: ctx.otherProfilePicture,
      // Lets the chat screen tell "nobody's said anything yet" apart from
      // "this history was deleted" — see services/chatCleanupService.js.
      readOnly,
      chatDeletedAt: ctx.request.chatDeletedAt,
      chatDeletedReason: ctx.request.chatDeletedReason,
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

    const ctx = await resolveParticipants(requestId, userId);
    if (!ctx) {
      return res
        .status(403)
        .json({
          success: false,
          message: "You are not part of this conversation.",
        });
    }
    if (rejectUnlessWritable(res, ctx.request)) return;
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

    const messageOut = hidePhotoStorage(message.toObject());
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

    if (!(await isUserInChatRoomAsync(ctx.otherUserId, requestId))) {
      try {
        const recipient = await userModel
          .findById(ctx.otherUserId)
          .select(
            "fcmToken pushToken expoPushToken notificationPrefs quietHours",
          );
        if (recipient && chatPushAllowed(recipient)) {
          const senderName = req.user.name || "New message";
          const body = imagePayload
            ? text
              ? `📷 ${text}`
              : "📷 Photo"
            : text
              ? text
              : "📍 Shared a location";

          await sendChatPush({
            recipient,
            senderId: userId,
            senderName,
            body,
            requestId,
          });
        }
      } catch (err) {
        console.error("Error sending chat push notification:", err.message);
      }
    }
  } catch (error) {
    // The response may already have gone out (push work runs after it).
    if (res.headersSent) return;
    res.status(500).json({ success: false, message: error.message });
  }
};

// New-engine cards share one status value; chatAccess() decides per row.
const CHAT_ROW_STATUSES = [...CHAT_READABLE_STATUSES, "lifecycle_v2"];

const getRequestRows = async (userId) => {
  // Seeker-side requests and the donor-profile lookup don't depend on each
  // other, so fetch them together; .lean() skips document hydration (only
  // plain field reads happen below).
  const [asSeeker, donorDoc] = await Promise.all([
    DonationRequest.find({
      seekerId: userId,
      status: { $in: CHAT_ROW_STATUSES },
    })
      .populate({
        path: "donorId",
        populate: { path: "userId", select: "name profilePicture" },
      })
      .lean(),
    Donor.findOne({ userId }).select("_id").lean(),
  ]);
  const asDonor = donorDoc
    ? await DonationRequest.find({
        donorId: donorDoc._id,
        status: { $in: CHAT_ROW_STATUSES },
      })
          .populate("seekerId", "name profilePicture")
        .lean()
    : [];

  return [
    ...asSeeker.map((r) => ({
      requestId: r._id,
      otherUserId: r.donorId?.userId?._id,
      otherName: r.donorId?.fullName || r.donorId?.userId?.name || "Donor",
      otherProfilePicture: r.donorId?.userId?.profilePicture || "",
      status: r.status,
      engine: r.engine,
      lc: r.lc,
      updatedAt: r.updatedAt,
    })),
    ...asDonor.map((r) => ({
      requestId: r._id,
      otherUserId: r.seekerId?._id,
      otherName: r.seekerName || r.seekerId?.name || "Seeker",
      otherProfilePicture: r.seekerId?.profilePicture || "",
      status: r.status,
      engine: r.engine,
      lc: r.lc,
      updatedAt: r.updatedAt,
    })),
  ].filter((row) => row.otherUserId && chatAccess(row).read);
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
    status: activeRow.status,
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

// GET /chat/user/:otherUserId/messages — full message history with one
// person, merged across every accepted/completed request you've shared with
// them. Backs the "Chats" tab bar so opening it shows the complete
// conversation instead of just whichever single request you tapped.
exports.getUserMessages = async (req, res) => {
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

    const requestIds = shared.map((r) => r.requestId);
    // New messages sent from this merged view go through the most recently
    // updated shared request that is still writable; if none is, the whole
    // thread is read-only.
    const active = pickActiveRow(shared);
    const activeRequestId = active.row.requestId;
    const readOnly = active.readOnly;
    const otherName = active.row.otherName;
    const otherProfilePicture = active.row.otherProfilePicture || "";

    // Paginated mode (?limit=N[&before=cursor]); without `limit` the legacy
    // full-history response below is unchanged.
    const pageLimit = parseLimit(req.query.limit, MESSAGE_PAGE);
    if (pageLimit !== null) {
      const parsed = parseBefore(req.query.before);
      if (parsed.error) {
        return res.status(400).json({ success: false, message: parsed.error });
      }
      const { before } = parsed;
      const [cutoff, presence] = await Promise.all([
        getDeletionCutoff(userId, otherUserId),
        before ? Promise.resolve({}) : getPeerPresence(otherUserId),
      ]);
      const page = await fetchMessagePage({
        requestIds,
        userId,
        cutoff,
        before,
        limit: pageLimit,
      });
      // Opening the thread marks it read (as before) — but paging back through
      // history must not re-run that for every older page.
      if (!before) await markMessagesRead({ readerId: userId, requestIds });
      return res.status(200).json({
        success: true,
        messages: page.items,
        pagination: {
          limit: pageLimit,
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
        },
        otherUserId,
        otherName,
        otherProfilePicture,
        requestIds,
        activeRequestId,
        readOnly,
        ...presence,
      });
    }

    const [rawMessages, cutoff, presence] = await Promise.all([
      Message.find({ requestId: { $in: requestIds } })
        .sort({ createdAt: 1 })
        .limit(1000)
        .lean(),
      getDeletionCutoff(userId, otherUserId),
      getPeerPresence(otherUserId),
    ]);
    let messages = rawMessages.map(withMessageDefaults);
    if (cutoff) {
      messages = messages.filter((m) => m.createdAt > cutoff);
    }

    // Same effect as before (everything addressed to this user in these
    // threads becomes read), plus the senders are told live so their ticks
    // turn blue.
    await markMessagesRead({ readerId: userId, requestIds });

    const payload = messages
      .filter((m) => visibleToViewer(m, userId))
      .map((m) => serializeMessage(m, userId));

    await attachReplyPreviews(payload);

    res
      .status(200)
      .json({
        success: true,
        messages: payload,
        otherUserId,
        otherName,
        otherProfilePicture,
        requestIds,
        activeRequestId,
        readOnly,
        ...presence,
      });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateLiveLocation = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { requestId, messageId } = req.params;
    const { latitude, longitude } = req.body;

    if (latitude == null || longitude == null) {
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

    if (rejectUnlessWritable(res, ctx.request)) return;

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

    emitToRoom(`chat_${requestId}`, "chat_location_update", {
      requestId,
      messageId: message._id,
      latitude,
      longitude,
      isLive: true,
      expiresAt: message.location.expiresAt,
    });

    res.status(200).json({ success: true, message });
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

    emitToRoom(`chat_${requestId}`, "chat_location_update", {
      requestId,
      messageId: message._id,
      latitude: message.location.latitude,
      longitude: message.location.longitude,
      isLive: false,
      expiresAt: message.location.expiresAt,
    });

    res.status(200).json({ success: true, message });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteConversation = async (req, res) => {
  try {
    const userId = (req.user.id || req.user._id).toString();
    const { otherUserId } = req.params;
    const forEveryone = !!req.body?.forEveryone;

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

    const requestIds = shared.map((r) => r.requestId);

    // "Delete for everyone" used to hard-delete every message (and image) the
    // two people ever exchanged, for both of them. That permanently destroyed
    // history the other participant (and support / moderation) relies on, so
    // it is disabled: both options now hide the conversation for the
    // requester only (the existing per-user cutoff). The other participant's
    // history is untouched. Data retention is a separate, policy-driven job.
    await ChatDeletion.findOneAndUpdate(
      { userId, otherUserId },
      { deletedAt: new Date() },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    if (forEveryone) {
      console.log(
        JSON.stringify({
          evt: "chat_delete_for_everyone_downgraded",
          at: new Date().toISOString(),
          userId,
          otherUserId,
          requestCount: requestIds.length,
        }),
      );
    }

    res.status(200).json({ success: true, forEveryone: false, hiddenForMeOnly: true });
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

    // Image messages used to be hard-deleted (document + stored file). They
    // now become a tombstone like any other message, and the original image
    // is KEPT in storage and in the document: serializeMessage() never sends
    // the content of a deletedForEveryone message to either participant, so
    // it is hidden from both, but history is not destroyed.
    if (message.image?.url) {
      message.deletedForEveryone = true;
      message.deletedAt = new Date();
      await message.save();

      emitToUser(ctx.otherUserId, "chat_message_deleted", {
        requestId: String(message.requestId),
        messageId,
        forEveryone: true,
      });

      return res
        .status(200)
        .json({ success: true, forEveryone: true, messageId });
    }

    message.text = "";
    message.image = undefined;
    message.location = undefined;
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
    if (rejectUnlessWritable(res, ctx.request)) return;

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

    const fresh = await Message.findById(messageId).select("reactions");
    const payload = {
      requestId: String(requestId),
      messageId: String(messageId),
      reactions: serializeReactions(fresh?.reactions),
    };

    emitToUser(ctx.otherUserId, "message_reaction", payload);
    emitToUser(userId, "message_reaction", payload);

    res.status(200).json({ success: true, ...payload });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
