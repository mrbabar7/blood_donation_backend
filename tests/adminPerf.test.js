// Run with:  node --test tests/adminPerf.test.js
// Proves the admin-dashboard speed fixes by recording exactly which database calls are made.
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const inject = (rel, exp) => { const id = require.resolve(path.join(__dirname, "..", rel)); require.cache[id] = { id, filename: id, loaded: true, exports: exp }; };
const lean = (v) => ({ select() { return this; }, sort() { return this; }, limit() { return this; }, skip() { return this; }, populate() { return this; }, lean: async () => v, then(a, b) { return Promise.resolve(v).then(a, b); } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ cacheHandler ------------------------------ */
test("cacheHandler: 20 simultaneous requests run the handler ONCE; later ones within the TTL run it zero times", async () => {
  const { cacheHandler } = require("../utils/cacheHandler");
  const { invalidate } = require("../utils/ttlCache");
  invalidate("t:one");
  let runs = 0;
  const h = cacheHandler(() => "t:one", 5000, async (req, res) => { runs++; await sleep(20); res.status(200).json({ ok: true, n: runs }); });
  const mk = () => { const o = { code: 0, body: null }; return { o, res: { status(c) { o.code = c; return this; }, json(b) { o.body = b; return this; } } }; };
  const rs = Array.from({ length: 20 }, mk);
  await Promise.all(rs.map((r) => h({}, r.res)));
  assert.equal(runs, 1);
  assert.ok(rs.every((r) => r.o.code === 200 && r.o.body.ok));
  const again = mk(); await h({}, again.res);
  assert.equal(runs, 1);
});

test("cacheHandler: failures are NEVER cached (404/500 responses and thrown errors)", async () => {
  const { cacheHandler } = require("../utils/cacheHandler");
  const { invalidate } = require("../utils/ttlCache");
  invalidate("t:err"); let runs = 0;
  const h = cacheHandler(() => "t:err", 5000, async (req, res) => { runs++; if (runs === 1) return res.status(500).json({ success: false }); if (runs === 2) throw new Error("boom"); res.status(200).json({ success: true }); });
  const call = async () => { const o = { code: 0, body: null }; await h({}, { status(c) { o.code = c; return this; }, json(b) { o.body = b; return this; } }); return o; };
  assert.equal((await call()).code, 500);
  assert.equal((await call()).code, 500); // thrown error -> 500, still not cached
  const ok = await call(); assert.equal(ok.code, 200); assert.equal(runs, 3);
});

test("cacheHandler: keys keep different variants apart (e.g. per timezone)", async () => {
  const { cacheHandler } = require("../utils/cacheHandler");
  const { invalidate } = require("../utils/ttlCache");
  invalidate("t:k:a"); invalidate("t:k:b");
  const h = cacheHandler((req) => `t:k:${req.q}`, 5000, async (req, res) => res.status(200).json({ v: req.q }));
  const run = async (q) => { let b; await h({ q }, { status() { return this; }, json(x) { b = x; } }); return b; };
  assert.deepEqual([(await run("a")).v, (await run("b")).v, (await run("a")).v], ["a", "b", "a"]);
});

/* -------------------------------- dashboard -------------------------------- */
const calls = [];
const rec = (name, v) => (...a) => { calls.push(name); return typeof v === "function" ? v(...a) : lean(v); };
const aggOf = (v) => (...a) => { calls.push("aggregate"); return Promise.resolve(v); };
function setupDashboardFakes(over = {}) {
  calls.length = 0;
  const reqs = [{ requestedBloodType: "O+", completedAt: new Date("2026-11-20T10:00:00Z"), seekerName: "Sana" }];
  inject("models/platformSettingsModel.js", { findOne: () => lean({ criticalRequestAlertMinutes: 15 }) });
  inject("models/formModel.js", {
    Donor: { estimatedDocumentCount: async () => { calls.push("donor.estimated"); return 1200; }, countDocuments: async () => { calls.push("DONOR.COUNT"); return 0; }, find: () => lean([{ fullName: "Ali", createdAt: new Date("2026-11-21T09:00:00Z") }]) },
    DonationRequest: {
      countDocuments: async () => { calls.push("req.count"); return 7; },
      aggregate: (p) => { calls.push("req.aggregate"); const g = JSON.stringify(p); if (g.includes("requestedBloodType")) { calls.push("req.find.completed"); return Promise.resolve(reqs); } if (g.includes("avgMs")) return Promise.resolve(over.avg ?? [{ _id: null, avgMs: 90000 }]); return Promise.resolve([{ _id: "completed_seeker_confirmed", n: 5 }, { _id: "completed_admin_verified", n: 1 }, { _id: "pending", n: 2 }, { _id: "accepted", n: 1 }, { _id: "rejected", n: 1 }]); },
      find: () => { calls.push("req.find.recent"); return lean([{ requestedBloodType: "B+", seekerLocation: { city: "Lahore" }, createdAt: new Date("2026-11-21T10:00:00Z") }]); },
    },
  });
  inject("models/donationLogModel.js", { countDocuments: async () => 40, aggregate: () => Promise.resolve([{ _id: "2026-11-20", count: 3 }, { _id: "2026-11-21", count: 5 }]) });
  for (const m of ["hospitalModel", "bankModel", "ambulanceModel"]) inject(`models/${m}.js`, { countDocuments: async () => 2 });
}

test("dashboard: correct numbers, and NOTHING is loaded into memory just to be counted or averaged", async () => {
  setupDashboardFakes();
  delete require.cache[require.resolve("../controllers/admin/dashboardController.js")];
  const { _internals } = require("../controllers/admin/dashboardController.js");
  const out = await _internals.computeDashboard();
  assert.equal(out.kpis.verifiedDonors, 1200);
  assert.equal(out.kpis.pendingVerification, 6);                 // 3 org types x 2
  assert.equal(out.kpis.avgResponseSeconds, 90);                  // 90 000 ms -> 90 s, computed by the database
  assert.deepEqual(out.requestOutcomes, { completed: 60, pending: 30, rejected: 10 }); // 6 / (2+1) / 1 of 10
  assert.deepEqual(out.donationsChart, [{ date: "2026-11-20", count: 3 }, { date: "2026-11-21", count: 5 }]);
  assert.equal(out.activity[0].text, "Request sent: B+ needed in Lahore");   // newest first
  assert.ok(!calls.includes("DONOR.COUNT"), "must use the instant metadata count, not count every donor");
  // only the "latest 5" feeds may fetch documents; no month-wide / week-wide document loads
  assert.equal(calls.filter((c) => c.startsWith("req.find")).length, 2);
});

test("dashboard: no responses yet -> null average (not NaN), and empty month does not divide by zero", async () => {
  setupDashboardFakes({ avg: [] });
  delete require.cache[require.resolve("../controllers/admin/dashboardController.js")];
  const { _internals } = require("../controllers/admin/dashboardController.js");
  const out = await _internals.computeDashboard();
  assert.equal(out.kpis.avgResponseSeconds, null);
});

test("dashboard: 25 admins opening it together cost ONE set of queries (single-flight cache)", async () => {
  setupDashboardFakes();
  delete require.cache[require.resolve("../controllers/admin/dashboardController.js")];
  require("../utils/ttlCache").invalidate("admin:dashboard");
  const { getDashboard } = require("../controllers/admin/dashboardController.js");
  const outs = [];
  await Promise.all(Array.from({ length: 25 }, async () => { let b; await getDashboard({}, { status() { return this; }, json(x) { b = x; } }); outs.push(b); }));
  assert.equal(outs.length, 25); assert.ok(outs.every((o) => o.success));
  assert.equal(calls.filter((c) => c === "donor.estimated").length, 1);
});

/* --------------------------------- users --------------------------------- */
function setupUserFakes() {
  const state = { pipeline: null, distinctCalled: false, findCalled: false };
  const userFake = {
    estimatedDocumentCount: async () => 500000, countDocuments: async () => 3,
    find: () => { state.findCalled = true; return lean([{ _id: "u1", name: "A" }]); },
    aggregate: (p) => { state.pipeline = p; const r = Promise.resolve([{ rows: [{ _id: "u9", name: "Z" }], total: [{ n: 42 }] }]); r.allowDiskUse = () => r; return r; },
  };
  // find() is the per-PAGE donor lookup (only the ids shown on screen), which is fine and unchanged.
  const donorFake = { collection: { name: "donors" }, distinct: () => { state.distinctCalled = true; return Promise.resolve([]); }, estimatedDocumentCount: async () => 1, countDocuments: async () => 0,
    find: (f) => { state.pageDonorIds = f.userId.$in; return lean([{ userId: "u9", bloodType: "O+", district: "Lahore" }]); } };
  inject("models/userMode.js", userFake);
  inject("models/sessionModel.js", {}); inject("models/notificationModel.js", {});
  inject("models/supportMessageModel.js", { SupportConversation: {} });
  inject("models/formModel.js", { Donor: donorFake, DonationRequest: {} });
  inject("utils/sessionService.js", { revokeAllForUser: async () => {} });
  inject("controllers/notificationController.js", { createNotification: async () => {} });
  inject("services/socketService.js", { emitToUser: () => {} });
  inject("controllers/admin/auditLogController.js", { writeAuditLog: async () => {} });
  delete require.cache[require.resolve("../controllers/admin/usersController.js")];
  return state;
}
const resOf = () => { const o = { code: 200, body: null }; return { o, res: { status(c) { o.code = c; return this; }, json(b) { o.body = b; return this; } } }; };

test("users: filtering by role joins inside the database — it no longer loads every donor id into Node", async () => {
  const st = setupUserFakes();
  const { listUsers } = require("../controllers/admin/usersController.js");
  const { o, res } = resOf();
  await listUsers({ query: { role: "donor", page: "2", limit: "20" } }, res);
  assert.equal(o.code, 200); assert.equal(st.distinctCalled, false);
  const stages = st.pipeline.map((s) => Object.keys(s)[0]);
  assert.deepEqual(stages, ["$match", "$lookup", "$match", "$facet"]);
  assert.equal(st.pipeline[1].$lookup.from, "donors");
  assert.deepEqual(st.pipeline[2].$match._donorProbe, { $ne: [] });     // donor = has a donor profile
  const rows = st.pipeline[3].$facet.rows; assert.equal(rows[1].$skip, 20); assert.equal(rows[2].$limit, 20);
  assert.equal(o.body.pagination.total, 42);
  assert.equal(o.body.users.length, 1);
  assert.equal(o.body.users[0].role, "donor"); assert.equal(o.body.users[0].donor.bloodType, "O+");
  assert.deepEqual(st.pageDonorIds, ["u9"]);                        // donor details fetched for the visible page only
});

test("users: 'seeker' is the opposite join (no donor profile)", async () => {
  const st = setupUserFakes();
  const { listUsers } = require("../controllers/admin/usersController.js");
  await listUsers({ query: { role: "seeker" } }, resOf().res);
  assert.deepEqual(st.pipeline[2].$match._donorProbe, { $size: 0 });
});

test("users: with no filters the total comes from instant collection metadata", async () => {
  setupUserFakes();
  const { listUsers } = require("../controllers/admin/usersController.js");
  const { o, res } = resOf(); await listUsers({ query: {} }, res);
  assert.equal(o.body.pagination.total, 500000);
});

test("users: search keeps its old 'contains' behaviour, except a pasted email which can use the index", () => {
  setupUserFakes();
  const { _internals } = require("../controllers/admin/usersController.js");
  const plain = _internals.buildUserSearch("ali");
  assert.equal(plain.length, 3); assert.ok(plain[0].name.test("Khalid Ali Raza")); assert.ok(plain[1].email.test("x@khali.com")); // contains, as before
  assert.ok(_internals.buildUserSearch("+92300")[2].phone.test("+923001234567"));
  const email = _internals.buildUserSearch("Ayesha@Example.com");
  assert.equal(email.length, 1);
  assert.equal(email[0].email.source.startsWith("^"), true);            // anchored => index-friendly
  assert.ok(email[0].email.test("ayesha@example.com"));                 // emails are stored lowercase
  assert.equal(_internals.buildUserSearch("  "), null);
  assert.ok(_internals.buildUserSearch("@gmail.com")[1].email.test("zed@gmail.com")); // domain search still works
  assert.ok(_internals.buildUserSearch("a.b+c(d)")[0].name.test("a.b+c(d)"));         // regex metacharacters are escaped
});

test("users: if the database rejects the new pipeline (MongoDB < 5.0) the screen falls back to the old method instead of breaking", async () => {
  const st = setupUserFakes();
  const users = require("../models/userMode.js");
  users.aggregate = () => { const r = Promise.reject(new Error("let/pipeline cannot be used with localField")); r.allowDiskUse = () => r; r.catch(() => {}); return r; };
  const { listUsers } = require("../controllers/admin/usersController.js");
  const { o, res } = resOf();
  const origWarn = console.warn; console.warn = () => {};
  try { await listUsers({ query: { role: "donor" } }, res); } finally { console.warn = origWarn; }
  assert.equal(o.code, 200);
  assert.equal(st.distinctCalled, true);       // legacy path
  assert.equal(o.body.pagination.total, 3);    // from the legacy countDocuments fake
});
