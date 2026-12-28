const mongoose = require("mongoose");
const Notification = require("../models/notificationModel");
const userModel = require("../models/userMode"); // Ensure correct model path
const { Donor } = require("../models/formModel");
const { decide, pushEnabled } = require("../utils/notificationPrefs");
const { emailActivity } = require("../email-sender/mailer");
const {
  emitToUser,
  sendPushNotification,
} = require("../services/socketService");
const {
  NOTIFICATION_PAGE,
  parseLimit,
  decodeCursor,
  olderThanFilter,
  buildDescPage,
} = require("../utils/chatPagination");

// Request Lifecycle notifications have their own envelope (services/requestLifecycle/notifications.js).
// The others open their `link`; the app loads what it shows from the API, which checks access.
const isObjectIdString = (v) =>
  typeof v === "string" && /^[a-f0-9]{24}$/i.test(v);

exports.createNotification = async ({
  userId,
  title = "Blood Donation",
  message,
  link = "",
  params = {},
  data = {},
  // Optional. One of: requests | status | nearby | chat | calls |
  // eligibility. Lets the recipient's Notification preferences apply.
  // Leave unset (or pass critical) for anything that must always arrive.
  category = null,
  critical = false,
  // For the email copy: which look it gets, and the request it is about.
  type = null,
  requestId = null,
  // Set false when a dedicated email for the same event is sent elsewhere,
  // so the user doesn't get two emails for one thing.
  emailCopy = true,
  // Set false when the phone notification is sent elsewhere (chat: services/chat/push.js).
  push = true,
}) => {
  try {
    // 0. Honour the recipient's notification preferences.
    const prefUser = await userModel
      .findById(userId)
      .select("fcmToken pushToken notificationPrefs");
    if (!prefUser) return null; // the account was deleted in the meantime
    const verdict = decide(prefUser, category, critical);
    if (!verdict.inApp) return null;

    // 1. Normalize link and params
    const targetLink = link || data.link || data.url || "";
    const targetParams =
      Object.keys(params).length > 0 ? params : data.params || {};

    // 2. Save Notification to Database (In-App Inbox)
    const notification = new Notification({
      userId,
      message,
      link: targetLink,
      data: { ...data, params: targetParams },
      isRead: false,
    });
    const savedNotif = await notification.save();

    // Mirror the activity to the user's inbox (fire-and-forget, never throws).
    if (emailCopy) emailActivity({ userId, title, message, type, category, requestId });

    // 3. Emit Real-time Socket Event to Active Users
    emitToUser(userId, "new_notification_received", savedNotif);

    // 4. The user's FCM token (already loaded above with their preferences)
    const targetUser = prefUser;

    // Prefer fcmToken, fallback to pushToken
    const tokenToSend = targetUser?.fcmToken || targetUser?.pushToken;

    // Admin's Donor Detail "push notifications" toggle (donorsController.js
    // updateDonorControls) was never actually checked before this — the flag
    // flipped in the DB but every push still went out regardless. Only the
    // push channel is suppressed; the in-app notification above still saves
    // and still emits over the socket either way.
    const donorProfile = await Donor.findOne({ userId }).select("pushNotificationsEnabled");
    const pushAllowed = pushEnabled(targetUser, donorProfile);

    if (push && tokenToSend && pushAllowed && verdict.push) {
      // Explicit allow-list: no arbitrary data goes into the push.
      const pushPayload = {
        link: targetLink,
        url: targetLink,
        params: targetParams,
        notificationId: savedNotif._id.toString(),
      };

      await sendPushNotification(tokenToSend, title, message, pushPayload);
    }

    return savedNotif;
  } catch (err) {
    console.error("Error creating notification:", err);
  }
};

// API Endpoint: Get user notifications
exports.getNotifications = async (req, res) => {
  try {
    // Paginated mode (?limit=N[&cursor=...]): newest page first, older pages by
    // cursor. The first page also carries the user's TOTAL unread count, so the
    // badge stays right even when unread items sit on pages that are not loaded.
    // Without `limit` the original "latest 30" response is unchanged.
    const pageLimit = parseLimit(req.query.limit, NOTIFICATION_PAGE);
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
      const filter = { userId: req.user.id };
      if (cursor) {
        filter.$and = [
          olderThanFilter(cursor, (id) => new mongoose.Types.ObjectId(id)),
        ];
      }
      const [rows, unreadCount] = await Promise.all([
        Notification.find(filter)
          .sort({ createdAt: -1, _id: -1 })
          .limit(pageLimit + 1)
          .lean(),
        cursor
          ? Promise.resolve(undefined)
          : Notification.countDocuments({ userId: req.user.id, isRead: false }),
      ]);
      const page = buildDescPage(rows, pageLimit);
      return res.json({
        success: true,
        notifications: page.items,
        pagination: {
          limit: pageLimit,
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
        },
        ...(unreadCount !== undefined ? { unreadCount } : {}),
      });
    }

    const notifications = await Notification.find({ userId: req.user.id })
      .sort({ createdAt: -1 })
      .limit(30)
      .lean();
    res.json({ success: true, notifications });
  } catch (err) {
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch notifications" });
  }
};

// API Endpoint: Mark single notification as read
exports.markAsRead = async (req, res) => {
  try {
    // Scoped to req.user.id — previously this updated by _id alone, so any
    // authenticated user could mark (and thus probe the existence of) another
    // user's notification just by guessing/enumerating its id. deleteNotification
    // already scoped this way; this now matches it.
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: "Notification not found or unauthorized" });
    }
    // Idempotent: only the first read sets readAt; repeating the call (double
    // tap, push tap + inbox tap) is a harmless no-op that still returns it.
    let notif = await Notification.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id, isRead: false },
      { isRead: true, readAt: new Date() },
      { new: true },
    );
    if (!notif) {
      notif = await Notification.findOne({ _id: req.params.id, userId: req.user.id });
    }
    if (!notif) {
      return res.status(404).json({ success: false, message: "Notification not found or unauthorized" });
    }
    res.json({ success: true, notification: notif });
  } catch (err) {
    res.status(500).json({ success: false, message: "Failed to mark as read" });
  }
};

// API Endpoint: mark EVERY unread notification of this user as read - including
// the ones on pages the app has not loaded yet. Idempotent. Other devices are
// told through the same "notifications_read" event (`all: true`).
exports.markAllAsRead = async (req, res) => {
  try {
    const result = await Notification.updateMany(
      { userId: req.user.id, isRead: false },
      { $set: { isRead: true, readAt: new Date() } },
    );
    if (result.modifiedCount > 0) {
      emitToUser(req.user.id, "notifications_read", { ids: [], all: true });
    }
    res.json({ success: true, updated: result.modifiedCount || 0 });
  } catch (err) {
    res.status(500).json({ success: false, message: "Failed to mark notifications as read" });
  }
};

// Marks every UNREAD notification this user has about `requestId` (matching
// the request id) as read. Scoped to `userId`, so it
// can never touch anyone else's notifications, and idempotent: calling it again
// once everything is read changes nothing. Tells the user's connected devices
// which ids were read so badges / unread dots update immediately.
// Returns the ids that were newly marked read.
exports.markRequestNotificationsRead = async (userId, requestId) => {
  try {
    const rid = String(requestId || "");
    if (!userId || !isObjectIdString(rid)) return [];
    const unread = await Notification.find({
      userId,
      isRead: false,
      // Request Lifecycle notifications carry the card's id as cardId
      $or: [{ "data.requestId": rid }, { "data.cardId": rid }],
    })
      .select("_id")
      .lean();
    if (unread.length === 0) return [];
    const ids = unread.map((n) => n._id);
    await Notification.updateMany(
      { _id: { $in: ids }, userId, isRead: false },
      { $set: { isRead: true, readAt: new Date() } },
    );
    const idStrings = ids.map(String);
    emitToUser(userId, "notifications_read", { ids: idStrings, requestId: rid });
    return idStrings;
  } catch (err) {
    console.error("Error marking request notifications read:", err);
    return [];
  }
};

// API Endpoint: the user opened / acted on a request -> clear its notifications.
exports.markReadByRequest = async (req, res) => {
  try {
    if (!isObjectIdString(req.params.requestId)) {
      return res.status(400).json({ success: false, message: "Invalid request id" });
    }
    const ids = await exports.markRequestNotificationsRead(req.user.id, req.params.requestId);
    res.json({ success: true, updated: ids.length, ids });
  } catch (err) {
    res.status(500).json({ success: false, message: "Failed to mark notifications as read" });
  }
};
