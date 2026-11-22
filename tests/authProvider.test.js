const test = require("node:test");
const assert = require("node:assert/strict");
const { deriveAuthProvider, canChangePassword, linkedProviders } = require("../utils/authProvider");

test("stored authProvider wins over derivation", () => {
  assert.equal(deriveAuthProvider({ authProvider: "google", password: "x" }), "google");
});
test("legacy accounts are derived from what they hold", () => {
  assert.equal(deriveAuthProvider({ password: "h" }), "manual");
  assert.equal(deriveAuthProvider({ password: "h", googleId: "g" }), "manual");
  assert.equal(deriveAuthProvider({ googleId: "g" }), "google");
  assert.equal(deriveAuthProvider({ phone: "+923001234567" }), "phone");
});
test("an unknown stored value is ignored, never trusted", () => {
  assert.equal(deriveAuthProvider({ authProvider: "admin", googleId: "g" }), "google");
});
test("only manual accounts with a password can change a password", () => {
  assert.equal(canChangePassword({ authProvider: "manual", password: "h" }), true);
  assert.equal(canChangePassword({ authProvider: "google" }), false);
  assert.equal(canChangePassword({ authProvider: "phone" }), false);
  // google account that later set a password via recovery stays google
  assert.equal(canChangePassword({ authProvider: "google", password: "h" }), false);
  assert.equal(canChangePassword({ authProvider: "manual" }), false);
});
test("linkedProviders lists every working sign-in method", () => {
  assert.deepEqual(linkedProviders({ password: "h", googleId: "g", phone: "+92300" }), ["manual", "google", "phone"]);
});
