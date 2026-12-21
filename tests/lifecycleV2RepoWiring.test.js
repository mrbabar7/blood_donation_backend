// The real repository must not depend on properties attached to the legacy
// service's lazy Proxy export (found by the real-MongoDB race tests: every
// Simple Request create threw "reading 'ACTIVE_STATUSES'").
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("requestLifecycle/repo.js reads legacy constants from the constants module, not the Proxy", () => {
  const src = fs.readFileSync(path.join(__dirname, "../services/requestLifecycle/repo.js"), "utf8");
  assert.ok(!/legacy\.constants\b/.test(src));
  assert.ok(!/legacy\.stateMachine\b/.test(src));
  const { ACTIVE_STATUSES } = require("../services/donationLifecycle/constants");
  assert.ok(Array.isArray(ACTIVE_STATUSES) && ACTIVE_STATUSES.length > 0);
});
