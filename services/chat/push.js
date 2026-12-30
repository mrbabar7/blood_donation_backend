// Chat notifications: one per conversation, updated in place.
//
// Every push carries a complete snapshot of the conversation's unread messages (the last
// few lines and the count), so a lost or late push never leaves a wrong notification:
// the next one replaces it. Reading the conversation anywhere removes it. `seq` counts up
// with every push about a conversation: a phone ignores one it has already passed.
//
// Every signed-in device gets it (services/callDevices.js), and stops getting it with its
// session. Android gets data only and draws everything itself, without starting the app
// (modules/incoming-calls in the app). iPhones get a normal notification, which is replaced
// in place. An app from before devices were registered still gets the one on its account.
//
// A phone that was offline asks for the unread conversations as they are now (`current`),
// instead of showing what the waiting pushes say.
//
// Message text is left out when the person switched previews off, and always for
// conversations with organizations, which can be about health. Nothing here is logged.
const User = require("../../models/userMode");
const ChatState = require("../../models/chatStateModel");
const Session = require("../../models/sessionModel");
const devices = require("../callDevices");
const fcm = require("../fcm");
const { chatPushAllowed, pushEnabled, readPrefs } = require("../../utils/notificationPrefs");

const LINES = 5;
const LINE_CHARS = 160;
/** A second alert for the same conversation within this time updates silently. */
const QUIET_MS = 5000;
// A phone that was off for days still learns that there is something to ask for
const TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_CURRENT = 30;
const RETRY_MS = [1000, 4000, 15000];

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

let sender = fcm.viaFirebase;
let expoSender = (...a) => require("../expoPushService").sendExpoPush(...a);
function setSenders({ fcm: send, expo } = {}) {
  if (send) sender = send;
  if (expo) expoSender = expo;
}

const forget = (token) => Promise.all([
  devices.forgetToken("callFcmToken", token),
  User.updateMany({ fcmToken: token }, { $set: { fcmToken: null } }),
]);
const deliver = (message) => fcm.deliver(message, { send: (m) => sender(m), retries: RETRY_MS, onDead: forget, label: "chat push" });

/**
 * Where to send: { token, to, draws }. `to` is the session of the device, which must still be
 * the one signed in there. `draws`: the app draws the notification itself.
 */
async function targetsOf(user) {
  const list = (await devices.devicesOf(user._id)).filter((d) => d.fcmToken).map((d) => ({ token: d.fcmToken, to: d.sessionId, draws: d.platform !== "ios" }));
  const single = user.fcmToken || user.pushToken;
  // A token that belongs to a session follows that session, also when it has ended
  if (single && !(await Session.exists({ callFcmToken: single }))) list.push({ token: single, to: "", draws: user.chatPushVersion === 2 });
  return list;
}

/** The next number of a conversation's pushes. Never goes back, also if this record was lost. */
const nextSeq = async (userId, key) =>
  (await ChatState.findOneAndUpdate(
    { userId, key },
    [{ $set: { notifySeq: { $max: [{ $add: [{ $ifNull: ["$notifySeq", 0] }, 1] }, { $toLong: "$$NOW" }] } } }],
    { upsert: true, new: true, updatePipeline: true },
  ).lean()).notifySeq;

/** Where an app without its own chat notifications goes on a tap. */
const legacyTarget = (key, otherUserId) => {
  const id = key.slice(2);
  if (key[0] === "r") return { type: "chat", chatRoomId: id, senderId: String(otherUserId || ""), link: "/chat/[requestId]", params: JSON.stringify({ requestId: id }) };
  return { type: "service_chat", link: `/conversation/${id}${key[0] === "o" ? "?as=org" : ""}` };
};

const langOf = (user) => (user.language === "ur" ? "ur" : "en");

/** What a phone needs to draw the notification. Every value is text, as Firebase requires. */
function dataOf({ user, key, snapshot: s, seq, alert }) {
  const previews = readPrefs(user).messagePreviews !== false;
  const lines = s.messages.slice(-LINES).map((m) => lineOf(m, { previews, title: s.serviceTitle }));
  return {
    type: "chat_v2",
    key,
    // Not "title": expo-notifications would draw a second notification from a data push
    // that has one.
    name: clip(s.title, 80),
    lines: JSON.stringify(lines),
    unread: String(s.unread),
    at: String(lines.length ? lines[lines.length - 1].at : Date.now()),
    seq: String(seq),
    alert: alert ? "1" : "0",
    lang: langOf(user),
    ...(s.photo && /^https:\/\//.test(s.photo) ? { photo: s.photo } : {}),
  };
}

function buildMessage({ target, data, otherUserId }) {
  const { token, to } = target;
  const alert = data.alert === "1";
  if (target.draws) {
    // Not collapsible on purpose: Android keeps only four collapse keys per device, so a
    // fifth conversation would be lost while the phone is offline.
    return { token, data: { ...data, ...(to ? { to } : {}), sentAt: String(Date.now()) }, android: { priority: "high", ttl: TTL_MS } };
  }
  const { key, name, lang } = data;
  const heading = Number(data.unread) > 1 ? `${name} (${data.unread})` : name;
  const body = JSON.parse(data.lines).map((l) => lineText(l, lang)).filter(Boolean).join("\n");
  return {
    token,
    notification: { title: heading, body },
    data: { ...data, ...legacyTarget(key, otherUserId) },
    android: {
      priority: "high",
      ttl: TTL_MS,
      notification: { tag: key, channelId: "high_importance_v1", visibility: "private", ...(alert ? { sound: "default", defaultVibrateTimings: true } : { sound: "" }) },
    },
    apns: {
      headers: { "apns-collapse-id": key, "apns-priority": alert ? "10" : "5" },
      payload: { aps: { alert: { title: heading, body }, "thread-id": key, ...(alert ? { sound: "default" } : {}), "interruption-level": alert ? "active" : "passive" } },
    },
  };
}

const PUSH_FIELDS = "fcmToken pushToken expoPushToken chatPushVersion notificationPrefs language";

async function pushAllowed(user) {
  if (!chatPushAllowed(user)) return false;
  const { Donor } = require("../../models/formModel");
  const donor = await Donor.findOne({ userId: user._id }).select("pushNotificationsEnabled").lean();
  return pushEnabled(user, donor);
}

const isMuted = (state, now) => !!(state && state.mutedUntil && new Date(state.mutedUntil).getTime() > now);

/**
 * Shows or updates the notification of one conversation for one person.
 * `snapshot(previewsAllowed)` returns { messages (oldest first), unread, title, photo,
 * serviceTitle?, otherUserId? }. `quiet`: update what is there, never alert.
 */
async function notify({ userId, key, snapshot, quiet = false, now = Date.now() }) {
  const [user, state] = await Promise.all([User.findById(userId).select(PUSH_FIELDS).lean(), ChatState.findOne({ userId, key }).lean()]);
  if (!user || isMuted(state, now)) return false;
  if (quiet && !(state && state.notifiedAt)) return false;
  if (!(await pushAllowed(user))) return false;
  // Taken before the messages are read: a higher number always knows at least as much
  const seq = await nextSeq(userId, key);
  const s = await snapshot();
  if (!s || !s.unread) return quiet ? clear({ userId, key, user, state }) : false;
  // Of messages that arrive together, one makes a sound
  const alert = !quiet && (await ChatState.updateOne(
    { userId, key, $or: [{ alertedAt: null }, { alertedAt: { $lte: new Date(now - QUIET_MS) } }] },
    { $set: { alertedAt: new Date(now) } },
  )).modifiedCount === 1;
  await ChatState.updateOne({ userId, key }, { $set: { notifiedAt: new Date(now) } });

  const targets = await targetsOf(user);
  if (targets.length) {
    const data = dataOf({ user, key, snapshot: s, seq, alert });
    return (await Promise.all(targets.map((target) => deliver(buildMessage({ target, data, otherUserId: s.otherUserId }))))).some(Boolean);
  }
  if (user.expoPushToken && !quiet) {
    const lines = s.messages.slice(-1).map((m) => lineOf(m, { previews: readPrefs(user).messagePreviews !== false, title: s.serviceTitle }));
    const r = await expoSender(user.expoPushToken, { title: s.title, body: lines.length ? lineText(lines[0], langOf(user)) : "", data: legacyTarget(key, s.otherUserId) }, async (token) => {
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
  const seq = await nextSeq(userId, key);
  await ChatState.updateOne({ userId, key }, { $set: { notifiedAt: null, alertedAt: null } });
  const u = user || (await User.findById(userId).select(PUSH_FIELDS).lean());
  if (!u) return false;
  const targets = (await targetsOf(u)).filter((t) => t.draws);
  const at = String(Date.now());
  // Not waited for: opening a conversation must not hang on Google
  for (const { token, to } of targets) deliver({ token, data: { type: "chat_read", key, at, seq: String(seq), ...(to ? { to } : {}) }, android: { priority: "normal", ttl: TTL_MS } });
  return targets.length > 0;
}

/**
 * The notifications this person should have now, newest first, in the same form as a push.
 * `at`: anything newer than this is not in it. `snapshotOf(key)` authorizes the person and
 * returns null for a conversation they may not read any more.
 */
async function current(userId, snapshotOf, now = Date.now()) {
  const user = await User.findById(userId).select(PUSH_FIELDS).lean();
  if (!user || !(await pushAllowed(user))) return { at: now, items: [] };
  const states = await ChatState.find({ userId, notifiedAt: { $ne: null } }).sort({ notifiedAt: -1 }).limit(MAX_CURRENT).lean();
  const items = await Promise.all(states.filter((st) => !isMuted(st, now)).map(async (st) => {
    const seq = await nextSeq(userId, st.key);
    const s = await snapshotOf(st.key).catch(() => null);
    return s && s.unread ? dataOf({ user, key: st.key, snapshot: s, seq, alert: true }) : null;
  }));
  return { at: now, items: items.filter(Boolean).sort((a, b) => Number(b.at) - Number(a.at)) };
}

module.exports = { notify, clear, current, buildMessage, dataOf, lineOf, setSenders, LINES };
