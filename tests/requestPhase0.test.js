// Request Lifecycle Phase 0 (owner decisions of 20 Dec 2026):
//   D-3  request history is never deleted (hiding: tests/earlierRequests.test.js)
//   Q-DISC-2 / priority 2  seeker phone, e-mail and address withheld from the donor
//        until Arrangement Confirmed
//   D-4  e-mail links never change a request
//   D-5  minimum supported app version for request actions
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const root = path.join(__dirname, "..");
const abs = (p) => path.join(root, p);
const hex = (n) => n.toString(16).padStart(24, "0");

const privacy = require("../services/requestPrivacy");
const { respondFromEmail } = require("../controllers/donorController/donorEmailResponce");
const gate = require("../middlewares/requestActionVersionGate");

const res = () => {
  const r = { statusCode: 200, body: null, headers: {} };
  r.status = (c) => ((r.statusCode = c), r);
  r.json = (b) => ((r.body = b), r);
  r.send = (b) => ((r.body = b), r);
  r.type = () => r;
  r.set = (k, v) => ((r.headers[k] = v), r);
  return r;
};
test("no user-facing code path deletes request history any more", () => {
  const userFacing = [
    "controllers/seekerController",
    "controllers/donorController",
    "controllers/donor&seekerController",
    "services/requestLifecycle",
  ];
  const files = [];
  for (const p of userFacing) {
    const full = abs(p);
    if (fs.statSync(full).isDirectory()) fs.readdirSync(full).forEach((f) => f.endsWith(".js") && files.push(path.join(full, f)));
    else files.push(full);
  }
  const bad = /DonationRequest\s*\.\s*(findByIdAndDelete|findOneAndDelete|deleteMany|deleteOne)\s*\(/;
  for (const f of files) {
    const code = fs
      .readFileSync(f, "utf8")
      .split("\n")
      .filter((l) => !l.trim().startsWith("//"))
      .join("\n");
    assert.ok(!bad.test(code), `${path.relative(root, f)} must not delete DonationRequest rows`);
  }
});

// ============================================================== e-mail (D-4) ====
test("the old e-mail accept/decline link changes nothing and only offers to open the app", async () => {
  const src = fs.readFileSync(abs("controllers/donorController/donorEmailResponce.js"), "utf8");
  assert.ok(!/require\([^)]*models/.test(src), "the e-mail endpoint does not touch the database");
  assert.ok(!/lifecycle|claim\(|findOneAndUpdate|updateOne|save\(/.test(src.replace(/\/\/.*$/gm, "")));
  for (const action of ["accept", "reject"]) {
    const out = res();
    await respondFromEmail({ params: { requestId: hex(42), action } }, out);
    assert.equal(out.statusCode, 200);
    assert.match(out.body, /Open the app to respond/);
    assert.match(out.body, /Nothing has been changed/);
    assert.match(out.body, new RegExp(`/requests/${hex(42)}`));
    assert.equal(out.headers["Cache-Control"], "no-store");
  }
  const out = res();
  await respondFromEmail({ params: { requestId: "<script>alert(1)</script>", action: "accept" } }, out);
  assert.ok(!out.body.includes("<script>alert"), "untrusted input is never echoed");
  assert.ok(!/href=/.test(out.body), "no link for an invalid id");
});

test("request activity e-mails link to the request in the app; others keep the generic link", () => {
  const { render, TEMPLATES } = require("../email-sender/templates");
  const brand = require("../email-sender/brand");
  const html = (vars) => {
    const out = (render ? render("activity", vars, "en") : TEMPLATES.activity(vars, "en"));
    return typeof out === "string" ? out : out.html || out.body || JSON.stringify(out);
  };
  const id = hex(77);
  assert.ok(html({ type: "request_received", message: "m", requestId: id }).includes(`${brand.REQUEST_LINK_BASE}/requests/${id}`));
  assert.ok(!html({ type: "reservation_update", message: "m", requestId: id }).includes(`/requests/${id}`));
  assert.ok(!html({ type: "request_received", message: "m", requestId: "bad" }).includes("/requests/"));
  assert.equal(brand.requestLink("javascript:alert(1)"), "");
});

// ===================================================== minimum app version (D-5) ====
const settings = { playStoreUrl: "https://play.example/app", appStoreUrl: "https://apps.example/app" };
test("version gate: off when no minimum is configured", () => {
  assert.equal(gate.evaluate({ headers: {}, minVersion: "", settings }).allowed, true);
  assert.equal(gate.evaluate({ headers: {}, minVersion: "not-a-version", settings }).allowed, true);
});

test("version gate: Android builds below the minimum are refused with the Play Store link", () => {
  const v = gate.evaluate({ headers: { "x-app-version": "1.0.0", "x-app-platform": "android" }, minVersion: "1.1.0", settings });
  assert.equal(v.allowed, false);
  assert.equal(v.body.code, "UPDATE_REQUIRED");
  assert.equal(v.body.platform, "android");
  assert.equal(v.body.updateUrl, settings.playStoreUrl);
  assert.match(v.body.message, /update the app/i);
});

test("version gate: iOS builds below the minimum are refused with the App Store link", () => {
  const v = gate.evaluate({ headers: { "x-app-version": "1.0.9", "x-app-platform": "ios" }, minVersion: "1.1", settings });
  assert.equal(v.allowed, false);
  assert.equal(v.body.platform, "ios");
  assert.equal(v.body.updateUrl, settings.appStoreUrl);
});

test("version gate: builds without a version header (all older builds) are refused once a minimum is set", () => {
  const android = gate.evaluate({ headers: { "user-agent": "okhttp/4.12.0" }, minVersion: "1.0.0", settings });
  assert.equal(android.allowed, false);
  assert.equal(android.body.updateUrl, settings.playStoreUrl);
  const ios = gate.evaluate({ headers: { "user-agent": "BloodDonation/1 CFNetwork/1490 Darwin/23.2.0" }, minVersion: "1.0.0", settings });
  assert.equal(ios.allowed, false);
  assert.equal(ios.body.updateUrl, settings.appStoreUrl);
});

test("version gate: equal and newer builds pass, numerically (1.10 > 1.9)", () => {
  for (const [client, min] of [["1.1.0", "1.1.0"], ["1.10.0", "1.9.9"], ["2.0", "1.99.99"], ["1.1.0.1", "1.1.0"]]) {
    assert.equal(gate.evaluate({ headers: { "x-app-version": client, "x-app-platform": "android" }, minVersion: min, settings }).allowed, true, `${client} >= ${min}`);
    assert.equal(gate.evaluate({ headers: { "x-app-version": client, "x-app-platform": "ios" }, minVersion: min, settings }).allowed, true, `${client} >= ${min} (iOS)`);
  }
  assert.equal(gate.evaluate({ headers: { "x-app-version": "garbage" }, minVersion: "1.0.0", settings }).allowed, false);
});

test("version gate middleware: 426 for unsupported builds, next() otherwise, env overrides settings", async () => {
  const run = async (g, headers) => {
    const out = res();
    let passed = false;
    await g.middleware({ headers }, out, () => (passed = true));
    return { out, passed };
  };
  const g1 = createGateWith({ minRequestActionVersion: "1.2.0", ...settings });
  let r = await run(g1, { "x-app-version": "1.1.0", "x-app-platform": "ios" });
  assert.equal(r.passed, false);
  assert.equal(r.out.statusCode, 426);
  assert.equal(r.out.body.code, "UPDATE_REQUIRED");
  r = await run(g1, { "x-app-version": "1.2.0", "x-app-platform": "android" });
  assert.equal(r.passed, true);

  const g2 = gate.createGate({ loadSettings: async () => ({ minRequestActionVersion: "" }), env: { MIN_REQUEST_ACTION_VERSION: "3.0.0" } });
  r = await run(g2, { "x-app-version": "2.9.9" });
  assert.equal(r.out.statusCode, 426);

  const g3 = gate.createGate({ loadSettings: async () => { throw new Error("db down"); }, env: {} });
  r = await run(g3, {});
  assert.equal(r.passed, true, "a settings outage never blocks users");
});
function createGateWith(s) {
  return gate.createGate({ loadSettings: async () => s, env: {} });
}

test("platform settings accept only dotted version numbers for the minimum", () => {
  const PlatformSettings = require("../models/platformSettingsModel");
  const ok = new PlatformSettings({ minRequestActionVersion: "1.2.0" }).validateSync();
  assert.equal(ok, undefined);
  const bad = new PlatformSettings({ minRequestActionVersion: "1.2.0; drop" }).validateSync();
  assert.ok(bad && bad.errors.minRequestActionVersion);
  assert.equal(new PlatformSettings({}).minRequestActionVersion, "");
});

test("RequestEvent is append-only", async () => {
  const Real = require("../models/requestEventModel");
  const hooks = Real.schema.s.hooks._pres;
  for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "deleteOne", "deleteMany", "findOneAndDelete", "replaceOne"]) {
    assert.ok((hooks.get(op) || []).length > 0, `${op} is blocked`);
  }
  await assert.rejects(() => Real.updateOne({}, { $set: { type: "x" } }).exec(), /append-only/);
  await assert.rejects(() => Real.deleteMany({}).exec(), /append-only/);
});

// ---------------------------------------------------------------------------
// Phase 0 review, decision 3: the DONOR's phone is hidden from the SEEKER until
// Arrangement Confirmed too (both directions).
// ---------------------------------------------------------------------------

test("seeker receives the donor's phone only once the arrangement is confirmed", () => {
  const donor = { _id: "d1", mobileNumber: "03001234567" };
  const confirmed = { status: "accepted", contactRevealedAt: new Date() };
  assert.equal(privacy.donorPhoneForSeeker(confirmed, donor), "03001234567");
  for (const request of [null, { status: "accepted" }, { engine: "v2", lc: { stage: "accepted" } }]) assert.equal(privacy.donorPhoneForSeeker(request, donor), null);
  assert.equal(privacy.donorPhoneForSeeker({ status: "accepted", contactRevealedAt: "not a date" }, donor), null);
});

test("chat and in-app calls do not depend on contact reveal (they keep working)", () => {
  for (const f of ["controllers/chatController.js", "services/callAuthService.js"]) {
    const code = fs.readFileSync(abs(f), "utf8");
    assert.doesNotMatch(code, /contactRevealedAt|requestPrivacy|mobileNumber|seekerPhone/, f);
  }
});

// ---------------------------------------------------------------------------
// Final Phase 0 review: request history is never deleted automatically, and the
// recovery audit script is read-only.
// ---------------------------------------------------------------------------

const walkJs = (dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "tests" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJs(p, out);
    else if (e.name.endsWith(".js")) out.push(p);
  }
  return out;
};
const codeOnly = (f) =>
  fs.readFileSync(f, "utf8").split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*")).join("\n");

test("no code anywhere in the backend deletes request rows or the requests collection", () => {
  const bad = /(DonationRequest|collection\(\s*["']donationrequests["']\s*\))\s*\.\s*(findByIdAndDelete|findOneAndDelete|deleteMany|deleteOne|remove|drop|bulkWrite)\s*\(/;
  for (const f of walkJs(root)) assert.ok(!bad.test(codeOnly(f)), `${path.relative(root, f)} deletes request rows`);
});

test("no code gives a request a TTL deletion date; the model declares no TTL index", () => {
  for (const f of walkJs(root)) {
    const code = codeOnly(f);
    // Any `expireAt: <value>` must be null (filters like `expireAt: { $ne: null }` are reads).
    for (const m of code.matchAll(/expireAt\s*:\s*([^,}\n]+)/g)) {
      const v = m[1].trim();
      assert.ok(v === "null" || v.startsWith("{") || v.startsWith("1") || /type:\s*Date/.test(m[0] + code.slice(m.index, m.index + 40)),
        `${path.relative(root, f)} sets expireAt to ${v}`);
    }
  }
  const model = codeOnly(abs("models/formModel.js"));
  assert.doesNotMatch(model, /requestSchema\.index\([^)]*expireAfterSeconds/);
});

test("scripts/auditDeletedRequests.js is read-only", () => {
  const code = codeOnly(abs("scripts/auditDeletedRequests.js"));
  assert.doesNotMatch(code, /\b(insert(One|Many)?|update(One|Many)?|replaceOne|delete(One|Many)?|findOneAnd(Update|Delete|Replace)|bulkWrite|drop|create(Index|Collection)?|save|rename)\s*\(/);
  assert.doesNotMatch(code, /\$out|\$merge/);
  assert.doesNotMatch(code, /require\(["']\.\.\/models/, "uses raw reads only, so no model hooks or index builds run");
  const ops = [...code.matchAll(/\.(find|aggregate|toArray|connect|disconnect|collection)\s*\(/g)].map((m) => m[1]);
  assert.ok(ops.includes("find") && ops.includes("aggregate"));
});
