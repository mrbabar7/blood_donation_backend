// Request Lifecycle Phase 0 (owner decisions of 20 Dec 2026):
//   D-3  request history is never deleted by users -> "Hide from My List"
//        + the IDOR on DELETE /history/delete-request/:requestId
//   Q-DISC-2 / priority 2  seeker phone, e-mail and address withheld from the donor
//        until Arrangement Confirmed
//   D-4  e-mail links never change a request
//   D-5  minimum supported app version for request actions
// Runs the real controllers / services against in-memory fakes: no database needed.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const root = path.join(__dirname, "..");
const abs = (p) => path.join(root, p);
const hex = (n) => n.toString(16).padStart(24, "0");

// ---- in-memory fakes ----------------------------------------------------------------
const SEEKER = hex(1);
const DONOR_USER = hex(2);
const DONOR_DOC = hex(3);
const STRANGER = hex(4); // signed in, but not part of any request below
const STRANGER_DONOR_DOC = hex(5);
const BOTH_USER = hex(6); // a user who is the seeker AND (via their donor profile) the donor
const BOTH_DONOR_DOC = hex(7);

const rows = new Map();
const events = [];
const calls = { deletes: 0, notifications: [], emits: [] };

const matches = (row, filter) =>
  Object.entries(filter).every(([k, v]) => {
    const actual = row[k];
    if (v === null) return actual === null || actual === undefined;
    if (v && typeof v === "object" && Array.isArray(v.$in)) return v.$in.map(String).includes(String(actual));
    return String(actual) === String(v);
  });
const q = (fn) => {
  const o = {
    select: () => o,
    sort: () => o,
    limit: () => o,
    populate: () => o,
    lean: () => Promise.resolve(fn()),
    then: (a, b) => Promise.resolve(fn()).then(a, b),
  };
  return o;
};
const clone = (r) => (r ? JSON.parse(JSON.stringify(r)) : r);
const DonationRequest = {
  findById: (id) => q(() => clone(rows.get(String(id)) || null)),
  find: (filter) => q(() => [...rows.values()].filter((r) => matches(r, filter)).map(clone)),
  updateOne: async (filter, update) => {
    const row = [...rows.values()].find((r) => matches(r, filter));
    if (!row) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(row, update.$set || {});
    return { matchedCount: 1, modifiedCount: 1 };
  },
  findOneAndUpdate: async (filter, update) => {
    const row = [...rows.values()].find((r) => matches(r, filter));
    if (!row) return null;
    Object.assign(row, update.$set || {});
    return { ...clone(row), toObject() { return clone(row); } };
  },
  // Any delete is a test failure: user actions must never delete request history.
  findByIdAndDelete: async () => {
    calls.deletes++;
  },
  findOneAndDelete: async () => {
    calls.deletes++;
  },
  deleteMany: async () => {
    calls.deletes++;
  },
  deleteOne: async () => {
    calls.deletes++;
  },
};
const donorDocs = { [DONOR_USER]: DONOR_DOC, [STRANGER]: STRANGER_DONOR_DOC, [BOTH_USER]: BOTH_DONOR_DOC };
const Donor = {
  findOne: (f) => q(() => (donorDocs[String(f.userId)] ? { _id: donorDocs[String(f.userId)] } : null)),
  findById: (id) => ({
    populate: async () =>
      String(id) === DONOR_DOC ? { _id: DONOR_DOC, fullName: "Donor", userId: { _id: DONOR_USER } } : null,
  }),
};
const RequestEvent = {
  create: async (e) => {
    if (e.eventKey && events.some((x) => x.eventKey === e.eventKey)) throw new Error("E11000 duplicate key");
    events.push(e);
    return e;
  },
};

const stubs = {
  [abs("models/formModel.js")]: { DonationRequest, Donor },
  [abs("models/requestEventModel.js")]: RequestEvent,
  [abs("models/userMode.js")]: { findById: async () => ({ name: "Seeker" }) },
  // Proxy: other exports (route handlers) resolve to no-op functions so the
  // routers can be loaded for the route-stack check.
  [abs("controllers/notificationController.js")]: new Proxy(
    { createNotification: async (n) => calls.notifications.push(n) },
    { get: (t, k) => (k in t ? t[k] : typeof k === "string" ? async () => {} : undefined) },
  ),
  [abs("services/donationLifecycle/notify.js")]: {
    emitStatus: (e) => calls.emits.push(e),
    notifyUser: async () => {},
  },
};
const origLoad = Module._load;
Module._load = function (request, parent, ...rest) {
  if (stubs[request]) return stubs[request];
  if (parent && request.startsWith(".")) {
    const resolved = path.resolve(path.dirname(parent.filename), request);
    const hit = stubs[resolved] || stubs[resolved + ".js"];
    if (hit) return hit;
  }
  return origLoad.call(this, request, parent, ...rest);
};

const deleteHistory = require("../controllers/donor&seekerController/deleteHistory");
const requestManagement = require("../controllers/seekerController/requestManagement");
const { deleteRejectedRequests } = require("../controllers/seekerController/deleteRejectedRequests");
const { cancelRequest } = require("../controllers/seekerController/cancelBloodRequest");
const { createRequestHistory } = require("../services/requestHistory");
const privacy = require("../services/requestPrivacy");
const { respondFromEmail } = require("../controllers/donorController/donorEmailResponce");
const gate = require("../middlewares/requestActionVersionGate");
const { TRANSITIONS, STATUS, TERMINAL_STATUSES } = require("../services/donationLifecycle/constants");

const res = () => {
  const r = { statusCode: 200, body: null, headers: {} };
  r.status = (c) => ((r.statusCode = c), r);
  r.json = (b) => ((r.body = b), r);
  r.send = (b) => ((r.body = b), r);
  r.type = () => r;
  r.set = (k, v) => ((r.headers[k] = v), r);
  return r;
};
const reqAs = (userId, params = {}, body = {}, query = {}) => ({ user: { _id: userId, id: userId }, params, body, query, headers: {} });
let seq = 100;
const addRequest = (status, extra = {}) => {
  const r = {
    _id: hex(seq++),
    seekerId: SEEKER,
    donorId: DONOR_DOC,
    status,
    seekerName: "Ayesha",
    seekerPhone: "+923001234567",
    seekerLocation: { province: "Punjab", city: "Lahore", addressLine: "House 12, Street 4" },
    seekerHiddenAt: null,
    donorDismissedAt: null,
    contactRevealedAt: null,
    ...extra,
  };
  rows.set(r._id, r);
  return r;
};
const fresh = () => {
  rows.clear();
  events.length = 0;
  calls.deletes = 0;
  calls.notifications.length = 0;
  calls.emits.length = 0;
};

// ================================================================== D-3 / IDOR ====
test("IDOR fixed: a signed-in stranger cannot delete or hide someone else's request", async () => {
  fresh();
  const r = addRequest("completed");
  for (const handler of [deleteHistory.deleteHistory, deleteHistory.hideRequest]) {
    const out = res();
    await handler(reqAs(STRANGER, { requestId: r._id }), out);
    assert.equal(out.statusCode, 404, "a non-participant gets the same answer as a missing request");
    assert.equal(out.body.code, "NOT_FOUND");
  }
  assert.equal(rows.get(r._id).seekerHiddenAt, null);
  assert.equal(rows.get(r._id).donorDismissedAt, null);
  assert.equal(calls.deletes, 0);
  assert.equal(events.length, 0);
});

test("the seeker's Hide from My List keeps the record, leaves the donor's copy and writes an audit event", async () => {
  fresh();
  const r = addRequest("completed");
  const out = res();
  await deleteHistory.hideRequest(reqAs(SEEKER, { requestId: r._id }), out);
  assert.equal(out.statusCode, 200);
  assert.equal(out.body.side, "seeker");
  assert.ok(rows.has(r._id), "record still exists");
  assert.ok(rows.get(r._id).seekerHiddenAt, "hidden for the seeker");
  assert.equal(rows.get(r._id).donorDismissedAt, null, "the donor's list is unaffected");
  assert.equal(calls.deletes, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "hidden_from_list");
  assert.equal(events[0].actorRole, "seeker");
});

test("the donor hides from their own list only", async () => {
  fresh();
  const r = addRequest("rejected");
  const out = res();
  await deleteHistory.deleteHistory(reqAs(DONOR_USER, { requestId: r._id }), out);
  assert.equal(out.statusCode, 200);
  assert.equal(out.body.side, "donor");
  assert.ok(rows.get(r._id).donorDismissedAt);
  assert.equal(rows.get(r._id).seekerHiddenAt, null, "the seeker's list is unaffected");
  assert.equal(calls.deletes, 0);
});

test("an active request cannot be hidden by either participant", async () => {
  fresh();
  for (const status of ["pending", "accepted", "locked", "on_hold", "donation_started", "seeker_not_yet", "donation_agreed"]) {
    const r = addRequest(status);
    for (const user of [SEEKER, DONOR_USER]) {
      const out = res();
      await deleteHistory.hideRequest(reqAs(user, { requestId: r._id }), out);
      assert.equal(out.statusCode, 409, `${status} must stay visible`);
      assert.equal(out.body.code, "REQUEST_STILL_ACTIVE");
    }
  }
  assert.equal(events.length, 0);
});

test("hiding is idempotent: a repeat tap changes nothing and writes no second event", async () => {
  fresh();
  const r = addRequest("expired");
  await deleteHistory.hideRequest(reqAs(SEEKER, { requestId: r._id }), res());
  const first = rows.get(r._id).seekerHiddenAt;
  const out = res();
  await deleteHistory.hideRequest(reqAs(SEEKER, { requestId: r._id }), out);
  assert.equal(out.statusCode, 200);
  assert.equal(out.body.alreadyHidden, true);
  assert.equal(rows.get(r._id).seekerHiddenAt, first);
  assert.equal(events.length, 1);
});

test("invalid and unknown ids answer not found", async () => {
  fresh();
  for (const id of ["not-an-id", hex(999), "{\"$ne\":null}"]) {
    const out = res();
    await deleteHistory.hideRequest(reqAs(SEEKER, { requestId: id }), out);
    assert.equal(out.statusCode, 404);
  }
});

test("a user who is both seeker and donor picks the side with `as`", async () => {
  fresh();
  const r = addRequest("completed", { seekerId: BOTH_USER, donorId: BOTH_DONOR_DOC });
  const out = res();
  await deleteHistory.hideRequest(reqAs(BOTH_USER, { requestId: r._id }, { as: "donor" }), out);
  assert.equal(out.body.side, "donor");
  assert.ok(rows.get(r._id).donorDismissedAt);
  assert.equal(rows.get(r._id).seekerHiddenAt, null);
});

test("old seeker endpoints hide instead of deleting, and only the caller's own requests", async () => {
  fresh();
  const mine = addRequest("rejected");
  const minePending = addRequest("pending");
  const theirs = addRequest("rejected", { seekerId: STRANGER });

  let out = res();
  await requestManagement.deleteSingleRequest(reqAs(STRANGER, { requestId: mine._id }), out);
  assert.equal(out.statusCode, 404, "DELETE /seeker/delete-request cannot touch another seeker's request");
  assert.equal(rows.get(mine._id).seekerHiddenAt, null);

  out = res();
  await requestManagement.deleteSingleRequest(reqAs(DONOR_USER, { requestId: mine._id }), out);
  assert.equal(out.statusCode, 404, "the donor cannot use the seeker endpoint");

  out = res();
  await requestManagement.deleteSingleRequest(reqAs(SEEKER, { requestId: minePending._id }), out);
  assert.equal(out.statusCode, 409);

  out = res();
  await deleteRejectedRequests(reqAs(SEEKER), out);
  assert.equal(out.statusCode, 200);
  assert.ok(rows.get(mine._id).seekerHiddenAt);
  assert.equal(rows.get(theirs._id).seekerHiddenAt, null, "another seeker's rows are untouched");

  out = res();
  await requestManagement.clearRequestHistory(reqAs(SEEKER, { status: "pending" }), out);
  assert.equal(out.statusCode, 400, "active statuses can't be cleared");

  out = res();
  await requestManagement.clearRequestHistory(reqAs(SEEKER, { status: "rejected" }), out);
  assert.equal(out.statusCode, 200);
  assert.equal(out.body.deletedCount, 0);
  assert.equal(rows.size, 3, "nothing was deleted");
  assert.equal(calls.deletes, 0);
});

test("Cancel Request keeps the request as Cancelled by Seeker (never deleted) and is a compare-and-set", async () => {
  fresh();
  const r = addRequest("pending");
  let out = res();
  await cancelRequest(reqAs(SEEKER, { donorId: DONOR_DOC }), out);
  assert.equal(out.statusCode, 200);
  assert.equal(rows.get(r._id).status, "cancelled_by_seeker");
  assert.ok(rows.get(r._id).cancelledAt);
  assert.equal(calls.deletes, 0);
  assert.equal(events.filter((e) => e.type === "cancelled_by_seeker").length, 1);
  assert.equal(calls.notifications.length, 1, "the donor is notified once");
  assert.equal(calls.emits.length, 1, "both parties get the live status update");

  out = res();
  await cancelRequest(reqAs(SEEKER, { donorId: DONOR_DOC }), out);
  assert.equal(out.statusCode, 404, "a second cancel finds no pending request");
  assert.equal(calls.notifications.length, 1, "no duplicate notification");

  const accepted = addRequest("accepted");
  out = res();
  await cancelRequest(reqAs(SEEKER, { donorId: DONOR_DOC }), out);
  assert.equal(rows.get(accepted._id).status, "accepted", "only a Pending request can be cancelled here");

  const other = addRequest("pending", { seekerId: STRANGER });
  out = res();
  await cancelRequest(reqAs(SEEKER, { donorId: DONOR_DOC }), out);
  assert.equal(rows.get(other._id).status, "pending", "another seeker's request is untouched");
});

test("lifecycle: Pending -> Cancelled by Seeker is a legal, final transition", () => {
  assert.ok(TRANSITIONS[STATUS.PENDING].includes(STATUS.CANCELLED_BY_SEEKER));
  assert.deepEqual(TRANSITIONS[STATUS.CANCELLED_BY_SEEKER], []);
  assert.ok(TERMINAL_STATUSES.includes(STATUS.CANCELLED_BY_SEEKER));
});

test("no user-facing code path deletes request history any more", () => {
  const userFacing = [
    "controllers/seekerController",
    "controllers/donorController",
    "controllers/donor&seekerController",
    "controllers/lifecycleController.js",
    "services/donationLifecycle",
    "services/requestHistory.js",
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

test("seeker lists and activity history leave out the caller's hidden rows", () => {
  const myRequests = fs.readFileSync(abs("controllers/seekerController/getMyRequests.js"), "utf8");
  assert.match(myRequests, /find\(\{ seekerId, seekerHiddenAt: null \}\)/);
  assert.match(myRequests, /const filter = \{ seekerId, seekerHiddenAt: null, \.\.\.rankFilter \}/);
  const activity = fs.readFileSync(abs("controllers/donor&seekerController/historyData.js"), "utf8");
  assert.match(activity, /seekerId: userId, seekerHiddenAt: null/);
  assert.match(activity, /donorDismissedAt: null/);
});

test("the request history service has no update path for another user's rows", async () => {
  // Defence in depth: even if the participant check were bypassed, the write itself
  // is scoped to the caller's side of the request.
  fresh();
  const r = addRequest("completed");
  const seen = [];
  const svc = createRequestHistory({
    DonationRequest: { ...DonationRequest, updateOne: async (f, u) => (seen.push(f), DonationRequest.updateOne(f, u)) },
    Donor,
    RequestEvent,
  });
  await svc.hideForUser({ requestId: r._id, userId: SEEKER });
  assert.equal(String(seen[0].seekerId), SEEKER);
  assert.deepEqual(seen[0].status.$in.sort(), [...TERMINAL_STATUSES].sort());
});

// ============================================================ contact privacy ====
const LEGACY_STATUSES = [
  "pending", "accepted", "locked", "on_hold", "donation_started", "seeker_not_yet", "donation_agreed",
  "completed", "rejected", "expired", "released", "auto_released", "donor_unable", "reported", "cancelled_by_seeker",
];

test("seeker phone, e-mail and full address are withheld from the donor in every legacy status", () => {
  for (const status of LEGACY_STATUSES) {
    const r = addRequest(status);
    const view = privacy.donorViewOfRequest(
      { ...r, seekerId: { _id: SEEKER, email: "seeker@example.com", profilePicture: "p.jpg" } },
    );
    const json = JSON.stringify(view);
    assert.ok(!json.includes("+923001234567"), `${status}: phone leaked`);
    assert.ok(!json.includes("House 12"), `${status}: address leaked`);
    assert.ok(!json.includes("seeker@example.com"), `${status}: e-mail leaked`);
    assert.equal(view.seekerId.city, "Lahore");
    assert.equal(view.seekerId.province, "Punjab");
    assert.equal(view.seekerId.fullName, "Ayesha");
    assert.equal(view.seekerId.contactShared, false);
    assert.equal(view.seekerPhone, "");
    assert.equal(view.seekerLocation.addressLine, "");
  }
});

test("contact details are shared only once Arrangement Confirmed is recorded", () => {
  const r = addRequest("accepted", { contactRevealedAt: new Date().toISOString() });
  const view = privacy.donorViewOfRequest({ ...r, seekerId: { _id: SEEKER, email: "seeker@example.com" } });
  assert.equal(view.seekerId.phone, "+923001234567");
  assert.equal(view.seekerId.addressLine, "House 12, Street 4");
  assert.equal(view.seekerId.email, "seeker@example.com");
  assert.equal(view.seekerId.contactShared, true);
  assert.equal(privacy.canDonorSeeSeekerContact({ contactRevealedAt: "not a date" }), false);
  assert.equal(privacy.canDonorSeeSeekerContact(null), false);
});

test("Mongoose documents are converted, not mutated", () => {
  const r = addRequest("pending");
  const doc = { toObject: () => ({ ...r }) };
  const view = privacy.donorViewOfRequest(doc, { _id: SEEKER });
  assert.equal(view.seekerPhone, "");
  assert.equal(r.seekerPhone, "+923001234567", "the stored request is not changed");
});

test("every donor-facing response and socket payload goes through the privacy filter", () => {
  const mustUse = [
    "controllers/donorController/urgentBloodRequest.js",
    "controllers/donorController/acceptBloodRequest.js",
    "controllers/donorController/markDonated.js",
    "controllers/seekerController/sendBloodRequest.js",
    "services/donationLifecycle/service.js",
  ];
  for (const f of mustUse) {
    const code = fs.readFileSync(abs(f), "utf8");
    assert.match(code, /donorViewOfRequest\(/, `${f} must use donorViewOfRequest`);
  }
  // The socket payload for a new request is built only by the privacy filter.
  const send = fs.readFileSync(abs("controllers/seekerController/sendBloodRequest.js"), "utf8");
  assert.ok(!/phone:\s*activeAddress\.phone/.test(send), "no seeker phone in the donor's socket payload");
  assert.ok(!/addressLine:\s*activeAddress\.addressLine,\n\s*\},\n\s*\};/.test(send));
  // The donor list no longer flattens the raw phone onto seekerId.
  const list = fs.readFileSync(abs("controllers/donorController/urgentBloodRequest.js"), "utf8");
  assert.ok(!/phone:\s*itemObj\.seekerPhone/.test(list));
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

test("request e-mail templates carry no Accept / Decline action links", () => {
  const tpl = fs.readFileSync(abs("email-sender/donorRequestEmailTemplate.js"), "utf8");
  assert.ok(!/\{acceptLink\}|\{rejectLink\}/.test(tpl));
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

test("every request-action route is protected by sign-in AND the version gate; reads are not gated", () => {
  const routers = {
    seeker: require("../routes/seekerRouter"),
    donor: require("../routes/donorRoutes"),
    history: require("../routes/historyRouter"),
  };
  const expectGated = {
    seeker: [
      "POST /send-request/:donorId", "DELETE /cancel-request/:donorId", "POST /complete", "DELETE /delete-rejected",
      "DELETE /delete-request/:requestId", "DELETE /clear-history/:status", "POST /requests/:requestId/lock",
      "POST /requests/:requestId/release", "POST /requests/:requestId/agree", "POST /requests/:requestId/disagree",
      "POST /requests/:requestId/report", "POST /renotify-released",
    ],
    donor: [
      "PUT /accept/:requestId", "PUT /mark-donated/:requestId", "PUT /reject/:requestId", "PUT /start-donation/:requestId",
      "PUT /cannot-donate/:requestId", "POST /requests/:requestId/nudge-seeker", "POST /requests/:requestId/dismiss",
    ],
    history: ["POST /requests/:requestId/hide", "DELETE /delete-request/:requestId"],
  };
  const expectReadOpen = { seeker: ["GET /my-requests"], donor: ["GET /my-requests"], history: ["GET /activity-history"] };
  for (const [name, router] of Object.entries(routers)) {
    const table = new Map();
    for (const layer of router.stack) {
      if (!layer.route) continue;
      for (const m of Object.keys(layer.route.methods)) {
        table.set(`${m.toUpperCase()} ${layer.route.path}`, layer.route.stack.map((s) => s.name || s.handle?.name));
      }
    }
    for (const key of expectGated[name]) {
      const chain = table.get(key);
      assert.ok(chain, `${name}: ${key} exists`);
      const iProtect = chain.indexOf("protect");
      const iGate = chain.indexOf("requireSupportedAppVersion");
      assert.ok(iProtect >= 0, `${name}: ${key} requires sign-in`);
      assert.ok(iGate > iProtect, `${name}: ${key} checks the app version after sign-in`);
    }
    for (const key of expectReadOpen[name]) {
      assert.ok(!table.get(key).includes("requireSupportedAppVersion"), `${name}: ${key} stays readable for old builds`);
    }
  }
});

test("platform settings accept only dotted version numbers for the minimum", () => {
  const PlatformSettings = require("../models/platformSettingsModel");
  const ok = new PlatformSettings({ minRequestActionVersion: "1.2.0" }).validateSync();
  assert.equal(ok, undefined);
  const bad = new PlatformSettings({ minRequestActionVersion: "1.2.0; drop" }).validateSync();
  assert.ok(bad && bad.errors.minRequestActionVersion);
  assert.equal(new PlatformSettings({}).minRequestActionVersion, "");
});

test("RequestEvent is append-only", async () => {
  delete stubs[abs("models/requestEventModel.js")];
  const Real = require("../models/requestEventModel");
  const hooks = Real.schema.s.hooks._pres;
  for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "deleteOne", "deleteMany", "findOneAndDelete", "replaceOne"]) {
    assert.ok((hooks.get(op) || []).length > 0, `${op} is blocked`);
  }
  await assert.rejects(() => Real.updateOne({}, { $set: { type: "x" } }).exec(), /append-only/);
  await assert.rejects(() => Real.deleteMany({}).exec(), /append-only/);
});

test("history preservation: declining a request no longer schedules it for TTL deletion", () => {
  const src = fs.readFileSync(path.join(__dirname, "../controllers/donorController/rejectBloodRequest.js"), "utf8");
  assert.doesNotMatch(src, /retainUntil\s*:/, "reject must not pass a TTL retention date");
  assert.doesNotMatch(src, /setDate\(.*\+ 7\)/);
  for (const f of [
    "controllers/seekerController/cancelBloodRequest.js",
    "services/requestHistory.js",
    "controllers/donor&seekerController/deleteHistory.js",
  ]) {
    const code = fs.readFileSync(path.join(__dirname, "..", f), "utf8");
    assert.doesNotMatch(code, /expireAt\s*:\s*(?!null)/, `${f} must not set a TTL`);
  }
});

// ---------------------------------------------------------------------------
// Phase 0 review, decision 3: the DONOR's phone is hidden from the SEEKER until
// Arrangement Confirmed too (both directions).
// ---------------------------------------------------------------------------

const ALL_LEGACY_STATUSES = Object.values(STATUS);

test("seeker never receives the donor's phone for any legacy status", () => {
  const donor = { _id: "d1", mobileNumber: "03001234567" };
  assert.equal(ALL_LEGACY_STATUSES.length, 15);
  for (const status of ALL_LEGACY_STATUSES) {
    assert.equal(privacy.donorPhoneForSeeker({ status }, donor), null, status);
    const view = privacy.seekerViewOfRequest({ _id: "r", status, donorId: { _id: "d1", fullName: "D", mobileNumber: "03001234567" } });
    assert.equal(view.donorId.mobileNumber, null, status);
    assert.equal(view.contactShared, false);
    assert.equal(view.donorId.fullName, "D", "the donor's name is still shown");
  }
  assert.equal(privacy.donorPhoneForSeeker(null, donor), null, "no request, no phone");
});

test("seeker receives the donor's phone only once the arrangement is confirmed", () => {
  const donor = { _id: "d1", mobileNumber: "03001234567" };
  const confirmed = { status: "accepted", contactRevealedAt: new Date() };
  assert.equal(privacy.donorPhoneForSeeker(confirmed, donor), "03001234567");
  const raw = { _id: "r", ...confirmed, donorId: { _id: "d1", mobileNumber: "03001234567" } };
  const view = privacy.seekerViewOfRequest(raw);
  assert.equal(view.donorId.mobileNumber, "03001234567");
  assert.equal(view.contactShared, true);
  assert.equal(privacy.donorPhoneForSeeker({ status: "accepted", contactRevealedAt: "not a date" }, donor), null);
});

test("seekerViewOfRequest does not mutate the stored request", () => {
  const raw = { _id: "r", status: "accepted", donorId: { _id: "d1", mobileNumber: "0300" } };
  privacy.seekerViewOfRequest(raw);
  assert.equal(raw.donorId.mobileNumber, "0300");
  const doc = { toObject: () => ({ _id: "r", status: "locked", donorId: { _id: "d1", mobileNumber: "0300" } }) };
  assert.equal(privacy.seekerViewOfRequest(doc).donorId.mobileNumber, null);
});

test("nearby-donor cards hide the phone even when the seeker's request is accepted", () => {
  const { shapeNearbyDonor } = require("../utils/nearbyDonors");
  const donor = { _id: "d1", userId: "u1", fullName: "D", bloodType: "A+", mobileNumber: "0300", isAvailable: true };
  for (const status of ["accepted", "locked", "on_hold", "donation_started", "donation_agreed"]) {
    const card = shapeNearbyDonor(donor, { request: { _id: "r", status }, now: new Date(), distanceKmValue: 1 });
    assert.equal(card.mobileNumber, null, status);
  }
  const revealed = shapeNearbyDonor(donor, {
    request: { _id: "r", status: "accepted", contactRevealedAt: new Date() },
    now: new Date(),
    distanceKmValue: 1,
  });
  assert.equal(revealed.mobileNumber, "0300");
});

test("every seeker-facing path builds the donor phone through the privacy rule", () => {
  const files = [
    "controllers/seekerController/seekerSearchDonor.js",
    "controllers/seekerController/showLandingPageDonors.js",
    "controllers/seekerController/getDonorDetailsForSeeker.js",
    "utils/nearbyDonors.js",
  ];
  for (const f of files) {
    const code = fs.readFileSync(abs(f), "utf8");
    assert.doesNotMatch(code, /\?\s*donor\.mobileNumber/, `${f} must not reveal the phone by status`);
    const outputs = code.match(/mobileNumber\s*:/g) || [];
    const guarded = code.match(/mobileNumber\s*:\s*donorPhoneForSeeker\(/g) || [];
    assert.ok(outputs.length > 0 && outputs.length === guarded.length, `${f}: every mobileNumber output is guarded`);
  }
  const myRequests = fs.readFileSync(abs("controllers/seekerController/getMyRequests.js"), "utf8");
  assert.match(myRequests, /const obj = seekerViewOfRequest\(r\)/);
  // The request lookups behind the cards must carry contactRevealedAt (or select everything).
  for (const f of ["controllers/seekerController/nearbyDonors.js", "controllers/seekerController/showLandingPageDonors.js"]) {
    const code = fs.readFileSync(abs(f), "utf8");
    for (const sel of code.match(/\.select\("[^"]*donorId[^"]*"\)/g) || [])
      assert.match(sel, /contactRevealedAt/, `${f}: ${sel}`);
  }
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

test("no code gives a request a TTL deletion date; the only TTL index is the legacy one", () => {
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
  assert.equal((model.match(/requestSchema\.index\([^)]*expireAfterSeconds/g) || []).length, 1);
  assert.match(codeOnly(abs("services/donationLifecycle/service.js")), /updateMany\(\s*\{\s*expireAt:\s*\{\s*\$ne:\s*null\s*\}\s*\},\s*\{\s*\$set:\s*\{\s*expireAt:\s*null\s*\}\s*\}/,
    "startup backfill clears the TTL date on every request");
});

test("scripts/auditDeletedRequests.js is read-only", () => {
  const code = codeOnly(abs("scripts/auditDeletedRequests.js"));
  assert.doesNotMatch(code, /\b(insert(One|Many)?|update(One|Many)?|replaceOne|delete(One|Many)?|findOneAnd(Update|Delete|Replace)|bulkWrite|drop|create(Index|Collection)?|save|rename)\s*\(/);
  assert.doesNotMatch(code, /\$out|\$merge/);
  assert.doesNotMatch(code, /require\(["']\.\.\/models/, "uses raw reads only, so no model hooks or index builds run");
  const ops = [...code.matchAll(/\.(find|aggregate|toArray|connect|disconnect|collection)\s*\(/g)].map((m) => m[1]);
  assert.ok(ops.includes("find") && ops.includes("aggregate"));
});
