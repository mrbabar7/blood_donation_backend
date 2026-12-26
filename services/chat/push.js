// Chat notifications: one per conversation, updated in place.
//
// Every push carries a complete snapshot of the conversation's unread messages (the last
// few lines and the count), so a lost or late push never leaves a wrong notification:
// the next one replaces it. Reading the conversation anywhere removes it.
//
// Apps that draw the notification themselves (User.chatPushVersion 2, Android) get data
// only. Older apps get a normal notification with a per-conversation tag, which Android
// and iOS also replace in place.
//
// Message text is left out when the person switched previews off, and always for
// conversations with organizations, which can be about health. Nothing here is logged.
const User = require("../../models/userMode");
const ChatState = require("../../models/chatStateModel");
const { chatPushAllowed, readPrefs } = require("../../utils/notificationPrefs");

const LINES = 5;
const LINE_CHARS = 160;
/** A second alert for the same conversation within this time updates silently. */
const QUIET_MS = 5000;
const TTL_MS = 24 * 3600 * 1000;

const TEXT = {
  en: { image: "📷 Photo", location: "📍 Location", hidden: "New message", service: "New message about {title}", count: "{n} new messages" },
  ur: { image: "📷 تصویر", location: "📍 مقام", hidden: "نیا پیغام", service: "{title} کے بارے میں نیا پیغام", count: "{n} نئے پیغامات" },
};
const clip = (s, n) => {
  const chars = [...String(s || "").replace(/\s+/g, " ").trim()];
  return chars.length > n ? `${chars.slice(0, n - 1).join("")}…` : chars.join("");
};

/** One notification line of a message: k = kind, t = text, at = time. */
const lineOf = (m, { previews, title }) => {
  const at = new Date(m.createdAt).getTime();
  if (title !== undefined) return { k: "service", t: clip(title, 80), at };
  if (!previews) return { k: "hidden", t: "", at };
  const kind = m.image && (m.image.url || m.image.publicId) ? "image" : m.location ? "location" : "text";
  return { k: kind, t: clip(m.text, LINE_CHARS), at };
};
const lineText = (l, lang) => {
  const T = TEXT[lang];
  if (l.k === "text") return l.t;
  if (l.k === "image") return l.t ? `📷 ${l.t}` : T.image;
  if (l.k === "service") return T.service.replace("{title}", l.t);
  return T[l.k] || T.hidden;
};

let sender = (message) => {
  const { messaging } = require("../../config/firebaseAdmin");
  return messaging ? messaging.send(message) : null;
};
let expoSender = (...a) => require("../expoPushService").sendExpoPush(...a);
function setSenders({ fcm, expo } = {}) {
  if (fcm) sender = fcm;
  if (expo) expoSender = expo;
}

const deadToken = (err) => {
  const code = (err && (err.code || (err.errorInfo && err.errorInfo.code))) || "";
  return code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token";
};
async function deliver(user, message) {
  try {
    await sender(message);
    return true;
  } catch (err) {
    if (deadToken(err)) await User.updateOne({ _id: user._id, fcmToken: message.token }, { $set: { fcmToken: null } }).catch(() => {});
    else console.error("chat push failed:", err && (err.code || err.message));
    return false;
  }
}

/** Where an app without its own chat notifications goes on a tap. */
const legacyTarget = (key, otherUserId) => {
  const id = key.slice(2);
  if (key[0] === "r") return { type: "chat", chatRoomId: id, senderId: String(otherUserId || ""), link: "/chat/[requestId]", params: JSON.stringify({ requestId: id }) };
  return { type: "service_chat", link: `/conversation/${id}${key[0] === "o" ? "?as=org" : ""}` };
};

function buildMessage({ user, key, title, photo, lines, unread, alert, otherUserId }) {
  const lang = user.language === "ur" ? "ur" : "en";
  const token = user.fcmToken || user.pushToken;
  const at = lines.length ? lines[lines.length - 1].at : Date.now();
  const body = lines.map((l) => lineText(l, lang)).filter(Boolean).join("\n");
  const heading = unread > 1 ? `${title} (${unread})` : title;
  const apns = {
    headers: { "apns-collapse-id": key, "apns-priority": alert ? "10" : "5" },
    payload: { aps: { alert: { title: heading, body }, "thread-id": key, ...(alert ? { sound: "default" } : {}), "interruption-level": alert ? "active" : "passive" } },
  };
  const data = {
    ...legacyTarget(key, otherUserId),
    key,
    // Not "title": expo-notifications would draw a second notification from a data push
    // that has one.
    name: clip(title, 80),
    lines: JSON.stringify(lines),
    unread: String(unread),
    at: String(at),
    alert: alert ? "1" : "0",
    lang,
    ...(photo && /^https:\/\//.test(photo) ? { photo } : {}),
  };
  if (user.chatPushVersion === 2) {
    // Not collapsible on purpose: Android keeps only four collapse keys per device, so a
    // fifth conversation would be lost while the phone is offline.
    return { token, data: { ...data, type: "chat_v2" }, android: { priority: "high", ttl: TTL_MS } };
  }
  return {
    token,
    notification: { title: heading, body },
    data,
    android: {
      priority: "high",
      ttl: TTL_MS,
      notification: { tag: key, channelId: "high_importance_v1", visibility: "private", ...(alert ? { sound: "default", defaultVibrateTimings: true } : { sound: "" }) },
    },
    apns,
  };
}

const PUSH_FIELDS = "fcmToken pushToken expoPushToken chatPushVersion notificationPrefs language";

async function pushAllowed(user) {
  if (!chatPushAllowed(user)) return false;
  const { Donor } = require("../../models/formModel");
  const donor = await Donor.findOne({ userId: user._id }).select("pushNotificationsEnabled").lean();
  return !donor || donor.pushNotificationsEnabled !== false;
}

/**
 * Shows or updates the notification of one conversation for one person.
 * `snapshot(previewsAllowed)` returns { messages (oldest first), unread, title, photo,
 * serviceTitle?, otherUserId? }. `quiet`: update what is there, never alert.
 */
async function notify({ userId, key, snapshot, quiet = false, now = Date.now() }) {
  const [user, state] = await Promise.all([User.findById(userId).select(PUSH_FIELDS).lean(), ChatState.findOne({ userId, key }).lean()]);
  if (!user) return false;
  if (state && state.mutedUntil && new Date(state.mutedUntil).getTime() > now) return false;
  if (quiet && !(state && state.notifiedAt)) return false;
  if (!(await pushAllowed(user))) return false;
  const s = await snapshot();
  if (!s || !s.unread) return quiet ? clear({ userId, key, user, state }) : false;
  const previews = readPrefs(user).messagePreviews !== false;
  const lines = s.messages.slice(-LINES).map((m) => lineOf(m, { previews, title: s.serviceTitle }));
  const last = state && state.notifiedAt ? new Date(state.notifiedAt).getTime() : 0;
  const alert = !quiet && now - last > QUIET_MS;
  await ChatState.updateOne({ userId, key }, { $set: { notifiedAt: new Date(now) } }, { upsert: true }).catch(() => {});

  if (user.fcmToken || user.pushToken) {
    return deliver(user, buildMessage({ user, key, title: s.title, photo: s.photo, lines, unread: s.unread, alert, otherUserId: s.otherUserId }));
  }
  if (user.expoPushToken && !quiet) {
    const lang = user.language === "ur" ? "ur" : "en";
    const r = await expoSender(user.expoPushToken, { title: s.title, body: lines.length ? lineText(lines[lines.length - 1], lang) : "", data: legacyTarget(key, s.otherUserId) }, async (token) => {
      await User.updateOne({ _id: userId, expoPushToken: token }, { $set: { expoPushToken: null } });
    });
    return !!(r && r.sent);
  }
  return false;
}

/** Removes the notification of a conversation that was read, cleared, muted or blocked. */
async function clear({ userId, key, user = null, state = undefined }) {
  const st = state === undefined ? await ChatState.findOne({ userId, key }).select("notifiedAt").lean() : state;
  if (!st || !st.notifiedAt) return false;
  await ChatState.updateOne({ userId, key }, { $set: { notifiedAt: null } });
  const u = user || (await User.findById(userId).select(PUSH_FIELDS).lean());
  if (!u || u.chatPushVersion !== 2 || !u.fcmToken) return false;
  return deliver(u, { token: u.fcmToken, data: { type: "chat_read", key, at: String(Date.now()) }, android: { priority: "normal", ttl: TTL_MS } });
}

module.exports = { notify, clear, buildMessage, lineOf, setSenders, LINES };
