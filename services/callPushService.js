// Pushes of the call lifecycle. A push is only a signal: the device asks the backend for the
// state of the call before it rings, answers or rejects.
//
//   INCOMING_CALL    high priority, dropped by Google/Apple once the call can't be answered
//   CALL_CANCELLED   stop ringing: answered elsewhere, cancelled or over
//   MISSED_CALLS     ALL missed calls not seen yet (count per caller). Every one carries the
//                    whole picture, so the newest replaces the notification on screen and a
//                    lost, late or repeated push never leaves a wrong number. total 0 removes it.
//
// Android gets data only and draws everything itself (modules/incoming-calls in the app).
// iPhones ring through PushKit/CallKit when that is configured, otherwise by an alert.
// Payloads name the caller and nothing else: no phone number, request or account id.
// Nothing here throws, and no payload is logged.
const callState = require("./callStateService");
const devices = require("./callDevices");
const apnsVoip = require("./apnsVoipService");

// Not worth ringing for less than this.
const MIN_RING_MS = 3_000;
const CANCEL_TTL_MS = 60_000;
const MISSED_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_CALLERS = 5;

const TEXT = {
  en: { ringing: "{name} is calling", someone: "Someone", tap: "Tap to answer", one: "Missed call from {name}", many: "{n} missed calls from {name}", total: "{n} missed calls", each: "{name} ({n})", more: "+{n} more" },
  ur: { ringing: "{name} کال کر رہے ہیں", someone: "کوئی", tap: "جواب دینے کے لیے ٹیپ کریں", one: "{name} کی مسڈ کال", many: "{name} کی {n} مسڈ کالز", total: "{n} مسڈ کالز", each: "{name} ({n})", more: "+{n} مزید" },
};
const fill = (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => String(v[k]));
const textOf = (language) => TEXT[language === "ur" ? "ur" : "en"];
const unix = (ms) => String(Math.floor(ms / 1000));
const clip = (s) => [...String(s || "").replace(/\s+/g, " ").trim()].slice(0, 60).join("");

const incomingData = ({ call, callerName, sessionId, now }) => ({
  type: "INCOMING_CALL",
  to: sessionId,
  callId: String(call._id),
  callerName: clip(callerName),
  expiresAt: String(new Date(call.expiresAt).getTime()),
  sentAt: String(now.getTime()),
  // The phone's clock may be wrong: how long the call still rings, counted from delivery at most.
  ttlMs: String(callState.remainingMs(call, now)),
});

function incomingMessage({ device, call, callerName, language, now = new Date() }) {
  const ttl = callState.remainingMs(call, now);
  const data = incomingData({ call, callerName, sessionId: device.sessionId, now });
  // One collapse key for ringing and cancelling: a phone that was offline gets only the last word.
  if (device.platform !== "ios") return { token: device.fcmToken, data, android: { priority: "high", ttl, collapseKey: "call" } };
  const T = textOf(language);
  return {
    token: device.fcmToken,
    data,
    apns: {
      headers: { "apns-push-type": "alert", "apns-priority": "10", "apns-expiration": unix(now.getTime() + ttl), "apns-collapse-id": `call_${call._id}` },
      payload: { aps: { alert: { title: fill(T.ringing, { name: data.callerName || T.someone }), body: T.tap }, sound: "default", "interruption-level": "time-sensitive" } },
    },
  };
}

const cancelMessage = ({ device, callId, reason }) => ({
  token: device.fcmToken,
  data: { type: "CALL_CANCELLED", to: device.sessionId, callId: String(callId), reason: reason || "" },
  ...(device.platform === "ios"
    ? { apns: { headers: { "apns-push-type": "background", "apns-priority": "5", "apns-expiration": unix(Date.now() + CANCEL_TTL_MS) }, payload: { aps: { "content-available": 1 } } } }
    : { android: { priority: "high", ttl: CANCEL_TTL_MS, collapseKey: "call" } }),
});

/** { total, callers: [{ n: name, c: count }], more, at } from calls that are newest first. */
function digestOf(calls, nameOf, at) {
  const counts = new Map();
  for (const c of calls) counts.set(String(c.callerId), (counts.get(String(c.callerId)) || 0) + 1);
  const all = [...counts].map(([id, c]) => ({ n: clip(nameOf(id)), c }));
  return { total: calls.length, callers: all.slice(0, MAX_CALLERS), more: Math.max(0, all.length - MAX_CALLERS), at };
}

function missedText(digest, language) {
  const T = textOf(language);
  const name = (c) => c.n || T.someone;
  if (digest.callers.length === 1) {
    const [c] = digest.callers;
    return { title: fill(c.c === 1 ? T.one : T.many, { n: c.c, name: name(c) }), body: "" };
  }
  const names = digest.callers.map((c) => (c.c > 1 ? fill(T.each, { name: name(c), n: c.c }) : name(c)));
  if (digest.more) names.push(fill(T.more, { n: digest.more }));
  return { title: fill(T.total, { n: digest.total }), body: names.join(language === "ur" ? "، " : ", ") };
}

function missedMessage({ device, digest, language }) {
  const data = {
    type: "MISSED_CALLS", to: device.sessionId, at: String(digest.at),
    total: String(digest.total), callers: JSON.stringify(digest.callers), more: String(digest.more),
  };
  if (device.platform !== "ios") {
    return { token: device.fcmToken, data, android: { priority: digest.total ? "high" : "normal", ttl: MISSED_TTL_MS, collapseKey: "missed_calls" } };
  }
  const { title, body } = missedText(digest, language);
  const aps = digest.total ? { alert: { title, body }, sound: "default", "thread-id": "missed_calls" } : { "content-available": 1 };
  return {
    token: device.fcmToken,
    data: { ...data, link: "/call-history" },
    apns: {
      headers: {
        "apns-push-type": digest.total ? "alert" : "background", "apns-priority": digest.total ? "10" : "5",
        "apns-expiration": unix(Date.now() + MISSED_TTL_MS), ...(digest.total ? { "apns-collapse-id": "missed_calls" } : {}),
      },
      payload: { aps },
    },
  };
}

// ---- sending --------------------------------------------------------------------------------

let sender = (message) => {
  const { messaging } = require("../config/firebaseAdmin");
  if (!messaging) throw new Error("Firebase is not configured");
  return messaging.send(message);
};
/** Tests replace the network with a function. */
const setSender = (fn) => { sender = fn; };

const DEAD = ["messaging/registration-token-not-registered", "messaging/invalid-registration-token"];
async function send(message) {
  if (!message.token) return false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await sender(message);
      return true;
    } catch (err) {
      const code = err.code || (err.errorInfo && err.errorInfo.code) || err.message;
      if (DEAD.includes(code)) { await devices.forgetToken("callFcmToken", message.token).catch(() => {}); return false; }
      const again = attempt === 0 && /unavailable|internal-error|timeout|network/i.test(code);
      if (!again) { console.error(`[call] ${message.data.type} push failed:`, code); return false; }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

/** Rings every signed-in device. The call is read again first: only one that rings now is sent. */
async function ring({ callId, callerName, language }) {
  const call = await require("../models/callModel").findById(callId);
  const now = new Date();
  if (!callState.isRinging(call, now) || callState.remainingMs(call, now) < MIN_RING_MS) return 0;
  const sent = await Promise.all((await devices.devicesOf(call.calleeId)).map(async (device) => {
    if (device.voipToken && apnsVoip.isConfigured()) {
      const r = await apnsVoip.sendVoip(device.voipToken, incomingData({ call, callerName, sessionId: device.sessionId, now }));
      if (r.sent) return true;
      console.error("[call] VoIP push failed:", r.reason);
      if (["BadDeviceToken", "Unregistered"].includes(r.reason)) await devices.forgetToken("callVoipToken", device.voipToken);
    }
    return send(incomingMessage({ device, call, callerName, language, now }));
  }));
  return sent.filter(Boolean).length;
}

const cancel = async ({ callId, userId, reason, exceptSessionId = null, closedAccount = false }) =>
  Promise.all((await devices.devicesOf(userId, { closedAccount }))
    .filter((d) => !exceptSessionId || d.sessionId !== String(exceptSessionId))
    .map((device) => send(cancelMessage({ device, callId, reason }))));

const missedCalls = async ({ userId, digest, language }) =>
  Promise.all((await devices.devicesOf(userId)).map((device) => send(missedMessage({ device, digest, language }))));

module.exports = { incomingMessage, cancelMessage, missedMessage, missedText, digestOf, setSender, ring, cancel, missedCalls };
