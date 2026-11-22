// Run with:  node --test tests/adminAuthCache.test.js
// Verifies the admin-auth fast path: far fewer database calls per request, WITHOUT weakening security.
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");
const Module = require("module");

// Use the real `jsonwebtoken` when it is installed (normal project). If it is not available (e.g. a bare
// sandbox), fall back to a small real HS256 implementation — never a permissive stub — so forged and
// non-admin tokens are genuinely rejected in this test.
let jwt;
const realJwt = (() => { try { const j = require("jsonwebtoken"); const t = j.sign({ a: 1 }, "k"); return typeof t === "string" && t.split(".").length === 3 ? j : null; } catch (_) { return null; } })();
if (realJwt) jwt = realJwt; else {
  const b64 = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
  const mac = (data, secret) => crypto.createHmac("sha256", secret).update(data).digest("base64url");
  jwt = {
    sign: (payload, secret) => { const h = b64({ alg: "HS256", typ: "JWT" }), p = b64(payload); return `${h}.${p}.${mac(`${h}.${p}`, secret)}`; },
    verify: (token, secret) => {
      const [h, p, sig] = String(token).split(".");
      const good = mac(`${h}.${p}`, secret);
      if (!sig || sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) throw new Error("invalid signature");
      return JSON.parse(Buffer.from(p, "base64url").toString());
    },
  };
  const origLoad = Module._load;
  Module._load = function (request, ...rest) { return request === "jsonwebtoken" ? jwt : origLoad.call(this, request, ...rest); };
}

// ---- fake models injected before the middleware is loaded ----
const calls = { admin: 0, session: 0, settings: 0, allow: 0, sessionWrites: [] };
let adminDoc, sessionDoc, settingsDoc, allowDocs;
const chain = (fn) => ({ select() { return this; }, lean: async () => fn(), then(res, rej) { return Promise.resolve(fn()).then(res, rej); } });
const FakeAdmin = { findById: () => { calls.admin++; return chain(() => adminDoc); }, hydrate: (o) => ({ ...o, __hydrated: true, save: async () => {} }) };
const FakeSession = {
  findById: () => { calls.session++; return chain(() => sessionDoc); },
  updateOne: (f, u) => { calls.sessionWrites.push(u); if (u.$set.revoked) sessionDoc = { ...sessionDoc, revoked: true }; if (u.$set.lastActivityAt) sessionDoc = { ...sessionDoc, lastActivityAt: u.$set.lastActivityAt }; return Promise.resolve(); },
};
const FakeSettings = { findOne: () => { calls.settings++; return chain(() => settingsDoc); } };
const FakeAllow = { find: () => { calls.allow++; return chain(() => allowDocs); } };
const inject = (rel, exp) => { const id = require.resolve(path.join(__dirname, "..", rel)); require.cache[id] = { id, filename: id, loaded: true, exports: exp }; };
inject("models/adminModel.js", FakeAdmin);
inject("models/adminSessionModel.js", FakeSession);
inject("models/platformSettingsModel.js", FakeSettings);
inject("models/ipAllowlistModel.js", FakeAllow);
inject("config/adminPermissions.js", { roleHasPermission: () => true, ensureRolesFresh: async () => {} });

const { protectAdmin } = require("../middlewares/adminAuthMiddleware");
const cache = require("../utils/adminAuthCache");

const token = (extra = {}) => jwt.sign({ adminId: "a1", isAdmin: true, sessionId: "s1", ...extra }, process.env.JWT_SECRET);
const run = async (opts = {}) => {
  const req = { headers: { authorization: `Bearer ${opts.token || token()}` }, ip: opts.ip || "1.2.3.4" };
  let status = 200, body = null, nexted = false;
  const res = { status(c) { status = c; return this; }, json(b) { body = b; return this; } };
  await protectAdmin(req, res, () => { nexted = true; });
  return { req, status, body, nexted };
};
const reset = () => {
  cache.clearAll();
  calls.admin = calls.session = calls.settings = calls.allow = 0; calls.sessionWrites = [];
  adminDoc = { _id: "a1", name: "Ali", role: "platform_admin", status: "active" };
  sessionDoc = { _id: "s1", revoked: false, lastActivityAt: new Date() };
  settingsDoc = { restrictAdminIpAllowlist: false, autoLockAdminSessionMinutes: 0 };
  allowDocs = [];
};

test("a request authenticates, and a burst of parallel requests shares ONE lookup of each thing", async () => {
  reset();
  const rs = await Promise.all(Array.from({ length: 12 }, () => run()));
  assert.ok(rs.every((r) => r.nexted && r.status === 200));
  assert.deepEqual([calls.admin, calls.session, calls.settings], [1, 1, 1]); // was 12 x 3 before
});

test("follow-up requests inside the window hit the database zero times", async () => {
  reset(); await run();
  const before = { ...calls };
  for (let i = 0; i < 20; i++) await run();
  assert.equal(calls.admin, before.admin); assert.equal(calls.session, before.session); assert.equal(calls.settings, before.settings);
});

test("each request gets its OWN document: mutating req.admin cannot leak into other requests", async () => {
  reset();
  const a = await run(); a.req.admin.totpTempSecret = "SECRET";
  const b = await run();
  assert.equal(b.req.admin.totpTempSecret, undefined);
  assert.notEqual(a.req.admin, b.req.admin);
});

test("a disabled admin is cut off immediately once the cache is cleared (team change on this server)", async () => {
  reset(); assert.equal((await run()).status, 200);
  adminDoc = { ...adminDoc, status: "disabled" }; cache.clearAll();
  const r = await run(); assert.equal(r.status, 401); assert.equal(r.nexted, false);
});

test("a revoked session is cut off immediately once the cache is cleared", async () => {
  reset(); assert.equal((await run()).status, 200);
  sessionDoc = { ...sessionDoc, revoked: true }; cache.clearAll();
  const r = await run(); assert.equal(r.status, 401); assert.match(r.body.message, /ended/);
});

test("even WITHOUT an explicit clear (other server instance) a revocation lands within the short TTL", async () => {
  reset(); process.env.ADMIN_SESSION_CACHE_MS = "5000";
  await run(); sessionDoc = { ...sessionDoc, revoked: true };
  // simulate the TTL window passing
  const realNow = Date.now; Date.now = () => realNow() + 6000;
  try { const r = await run(); assert.equal(r.status, 401); } finally { Date.now = realNow; }
});

test("idle auto-lock still locks, and 'last activity' is written rarely — not on every request", async () => {
  reset(); settingsDoc = { ...settingsDoc, autoLockAdminSessionMinutes: 30 };
  sessionDoc = { ...sessionDoc, lastActivityAt: new Date() };
  for (let i = 0; i < 25; i++) await run();
  assert.equal(calls.sessionWrites.length, 0); // active just now: no write at all (was 25 saves)
  sessionDoc = { ...sessionDoc, lastActivityAt: new Date(Date.now() - 5 * 60000) }; cache.clearAll();
  await run(); await run(); await run();
  assert.equal(calls.sessionWrites.length, 1); // one refresh for a burst, not three
  sessionDoc = { ...sessionDoc, lastActivityAt: new Date(Date.now() - 45 * 60000) }; cache.clearAll();
  const locked = await run(); assert.equal(locked.status, 401); assert.match(locked.body.message, /inactivity/);
  assert.ok(calls.sessionWrites.some((w) => w.$set.revoked === true));
});

test("IP allow-list is still enforced (and fails open when empty)", async () => {
  reset(); settingsDoc = { ...settingsDoc, restrictAdminIpAllowlist: true };
  allowDocs = [];
  assert.equal((await run()).status, 200); // empty list never locks everyone out
  allowDocs = [{ cidr: "203.0.113.0/24" }]; cache.clearAll();
  assert.equal((await run({ ip: "203.0.113.9" })).status, 200);
  assert.equal((await run({ ip: "198.51.100.4" })).status, 403);
  const n = calls.allow; await run({ ip: "198.51.100.4" }); assert.equal(calls.allow, n); // list cached
});

test("bad / non-admin tokens are still rejected without touching the database", async () => {
  reset();
  const noAdmin = await run({ token: jwt.sign({ adminId: "a1" }, process.env.JWT_SECRET) });
  assert.equal(noAdmin.status, 403);
  const forged = await run({ token: jwt.sign({ adminId: "a1", isAdmin: true }, "wrong-secret") });
  assert.equal(forged.status, 401);
  assert.equal(calls.admin, 0);
});
