const test = require("node:test");
const assert = require("node:assert/strict");
const notice = require("../services/legacyClientNotice");
const { extractHandshakeCredentials } = require("../services/socketAuth");

test("legacy builds (no X-Client-Realtime header) get the update notice; new builds do not", () => {
  assert.equal(notice.isLegacyClient({}), true);
  assert.equal(notice.isLegacyClient({ "x-client-realtime": "" }), true);
  assert.equal(notice.isLegacyClient({ "x-client-realtime": "auth-v1" }), false);
});

test("notice links to the right store and can be switched off", () => {
  const settings = { playStoreUrl: "https://play.example/app", appStoreUrl: "https://apps.example/app" };
  const android = notice.buildNotice({ userAgent: "okhttp/4.12.0", settings });
  assert.equal(android.actionType, "link");
  assert.equal(android.actionTarget, settings.playStoreUrl);
  assert.equal(notice.buildNotice({ userAgent: "BloodApp/1 CFNetwork/1490 Darwin/23.0", settings }).actionTarget, settings.appStoreUrl);
  const unknown = notice.buildNotice({ userAgent: "", settings });
  assert.equal(unknown.actionType, "none");
  assert.equal(unknown.dismissible, true);
  assert.match(unknown.title, /update required/i);
  assert.equal(notice.isEnabled({}), true);
  assert.equal(notice.isEnabled({ REALTIME_UPDATE_NOTICE: "off" }), false);
});

test("handshake credentials come from auth or the Authorization header, never the query", () => {
  assert.deepEqual(extractHandshakeCredentials({ auth: { token: " t1 " } }), { token: "t1", adminToken: "" });
  assert.deepEqual(extractHandshakeCredentials({ headers: { authorization: "Bearer t2" } }), { token: "t2", adminToken: "" });
  assert.deepEqual(extractHandshakeCredentials({ query: { token: "t3" } }), { token: "", adminToken: "" });
  assert.deepEqual(extractHandshakeCredentials({ auth: { adminToken: "a1" } }), { token: "", adminToken: "a1" });
  assert.deepEqual(extractHandshakeCredentials({ auth: { token: "x".repeat(5000) } }), { token: "", adminToken: "" });
});
