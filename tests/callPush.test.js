// What the call pushes look like on each kind of phone. Pure: no database, no Firebase.
const test = require("node:test");
const assert = require("node:assert/strict");
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const push = require("../services/callPushService");

const now = new Date("2026-12-01T10:00:00Z");
const call = { _id: "c1", status: "ringing", expiresAt: new Date(now.getTime() + 30000), requestId: "secret-request", callerId: "secret-user" };
const android = { sessionId: "s1", fcmToken: "t", platform: "android" };
const iphone = { ...android, platform: "ios" };
const digest = (...callers) => ({ total: callers.reduce((n, c) => n + c.c, 0), callers, more: 0, at: 5 });

test("incoming: Android gets data only, for exactly as long as the call rings", () => {
  const m = push.incomingMessage({ device: android, call, callerName: " Ali\n Khan ", now });
  assert.deepEqual(m, {
    token: "t",
    data: { type: "INCOMING_CALL", to: "s1", callId: "c1", callerName: "Ali Khan", expiresAt: String(call.expiresAt.getTime()), sentAt: String(now.getTime()), ttlMs: "30000" },
    android: { priority: "high", ttl: 30000, collapseKey: "call" },
  });
  assert.equal(push.cancelMessage({ device: android, callId: "c1" }).android.collapseKey, "call", "a phone that was offline gets only the last word");
});

test("incoming: the photo goes along, so that the phone can show it at once, if it is safe to load", () => {
  const photo = (callerPhoto) => push.incomingMessage({ device: android, call, callerName: "Ali", callerPhoto, now }).data.photo;
  assert.equal(photo("https://photos.test/ali.jpg"), "https://photos.test/ali.jpg");
  for (const bad of ["http://photos.test/a.jpg", "file:///a", `https://${"a".repeat(700)}`, null, undefined]) assert.equal(photo(bad), undefined);
});

test("incoming: an iPhone without PushKit gets an alert in its language, and no ids beyond the call", () => {
  const m = push.incomingMessage({ device: iphone, call, callerName: "Ali", language: "ur", now });
  assert.match(m.apns.payload.aps.alert.title, /^Ali /);
  assert.equal(m.apns.headers["apns-expiration"], String(Math.floor(call.expiresAt.getTime() / 1000)));
  assert.ok(!/secret/.test(JSON.stringify(m)));
});

test("missed calls: one caller, several calls, several callers, and more than fit", () => {
  assert.deepEqual(push.missedText(digest({ n: "Ali", c: 1 }), "en"), { title: "Missed call from Ali", body: "" });
  assert.deepEqual(push.missedText(digest({ n: "Ali", c: 3 }), "en"), { title: "3 missed calls from Ali", body: "" });
  assert.deepEqual(push.missedText(digest({ n: "Ali", c: 3 }, { n: "Omar", c: 1 }), "en"), { title: "4 missed calls", body: "Ali (3), Omar" });
  assert.equal(push.missedText(digest({ n: "Ali", c: 3 }), "ur").title, "Ali کی 3 مسڈ کالز");
  const many = push.digestOf([..."aabcdefg"].map((callerId) => ({ callerId })), (id) => id.toUpperCase(), 9);
  assert.deepEqual([many.total, many.callers[0], many.callers.length, many.more, many.at], [8, { n: "A", c: 2 }, 5, 2, 9]);
  assert.match(push.missedText(many, "en").body, /\+2 more$/);
});

test("missed calls: seen everywhere removes the notification without a sound", () => {
  const none = { total: 0, callers: [], more: 0, at: 7 };
  assert.equal(push.missedMessage({ device: android, digest: none }).android.priority, "normal");
  assert.deepEqual(push.missedMessage({ device: iphone, digest: none }).apns.payload.aps, { "content-available": 1 });
  const m = push.missedMessage({ device: iphone, digest: digest({ n: "Ali", c: 2 }), language: "en" });
  assert.deepEqual([m.data.link, m.apns.headers["apns-collapse-id"]], ["/call-history", "missed_calls"]);
});
