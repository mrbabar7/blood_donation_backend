// Feature F2: admin review and verification of Blood Bank applications on a real MongoDB
// (mongodb-memory-server). Admin routes run through the real router and the real
// permission check; the admin session itself is stubbed (the admin is named in a header).
// Covers claiming, checks, the video call, corrections and resubmission, approval rules,
// rejection, suspension, licence expiry, document access, notifications and the
// reservation guard. Files go to an in-memory store, so nothing leaves the machine.
//
// Needs the MongoDB binary. When it can't be downloaded every test is skipped with
// the reason, never reported as passed.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

let mongod = null;
let mongoose = null;
let skipReason = null;
let server = null;
let base = "";
let M = {};
let store = null;

// The real `protect` needs sessions and tokens; here the test names the user in a
// header and the stub loads that user from the database, exactly like req.user.
function injectAuth() {
  const id = require.resolve(path.join(__dirname, "..", "middlewares/authMiddleware.js"));
  const protect = async (req, res, next) => {
    const uid = req.headers["x-test-user"];
    const user = uid ? await M.User.findById(uid) : null;
    if (!user) return res.status(401).json({ success: false, message: "No token found, authorization denied" });
    req.user = user;
    next();
  };
  require.cache[id] = { id, filename: id, loaded: true, exports: { protect, optionalProtect: protect } };
}

const notes = [];
const audits = [];

// Admin session stub: the admin is named in a header; permissions use the real role matrix.
function injectAdminAuth() {
  const id = require.resolve(path.join(__dirname, "..", "middlewares/adminAuthMiddleware.js"));
  const { roleHasPermission } = require("../config/adminPermissions");
  const protectAdmin = async (req, res, next) => {
    const aid = req.headers["x-test-admin"];
    const admin = aid ? await M.Admin.findById(aid) : null;
    if (!admin) return res.status(401).json({ success: false, message: "Not authenticated" });
    req.admin = admin;
    next();
  };
  const requirePermission = (perm) => (req, res, next) =>
    roleHasPermission(req.admin.role, perm) ? next() : res.status(403).json({ success: false, message: "Your role doesn't have permission to do this." });
  require.cache[id] = { id, filename: id, loaded: true, exports: { protectAdmin, requirePermission, optionalAdmin: (q, s, n) => n() } };
}

test.before(async () => {
  try {
    const { MongoMemoryServer } = require("mongodb-memory-server-core");
    mongod = await MongoMemoryServer.create();
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${(err && err.message) || err}`.slice(0, 200);
    return;
  }
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "orgreview" });
  M = {
    User: require("../models/userMode"),
    Application: require("../models/organizationApplicationModel"),
    Organization: require("../models/organizationModel"),
    Branch: require("../models/organizationBranchModel"),
    Membership: require("../models/organizationMembershipModel"),
    Document: require("../models/organizationDocumentModel"),
    Event: require("../models/organizationEventModel"),
    Admin: require("../models/adminModel"),
    BloodBank: require("../models/bankModel"),
    Hospital: require("../models/hospitalModel"),
    Reservation: require("../models/reservationModel"),
  };
  for (const m of Object.values(M)) await m.syncIndexes();
  injectAuth();
  injectAdminAuth();
  const review = require("../services/organizations/review");
  review.setNotifier(async (n) => { notes.push(n); });
  review.setAuditWriter(async (a) => { audits.push(a); });
  const storage = require("../services/organizations/documentStorage");
  store = storage.createMemoryDocumentStorage();
  storage.setDocumentStorage(store);
  const express = require("express");
  const app = express();
  app.use(express.json());
  app.use("/organizations", require("../routes/organizationRouter"));
  app.use("/admin", require("../routes/adminRouter"));
  app.use("/forms", require("../routes/formRouter"));
  app.post("/reservations-test", async (req, res) => {
    req.user = await M.User.findById(req.headers["x-test-user"]);
    return require("../controllers/reservationController").createReservation(req, res);
  });
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

// ---- helpers ----------------------------------------------------------------------

let seq = 0;
async function makeUser(over = {}) {
  seq += 1;
  return M.User.create({ name: `User ${seq}`, email: `u${seq}@example.test`, isVerified: true, ...over });
}

async function call(user, method, url, body) {
  const headers = {};
  if (user && user.__admin) headers["x-test-admin"] = String(user._id);
  else if (user) headers["x-test-user"] = String(user._id);
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + url, { method, headers, body: payload });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n%%EOF\n");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

function fileForm(buffer, type, name = "doc.pdf") {
  const fd = new FormData();
  fd.append("file", new Blob([buffer], { type }), name);
  return fd;
}

const day = (offsetDays) => new Date(Date.now() + 5 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10);

const sections = (over = {}) => ({
  organization: { legalName: "City Blood Bank", tradingName: "City BB", legalForm: "trust", registrationNumber: "TR-555", registrationAuthority: "Registrar of Trusts, Lahore", ...(over.organization || {}) },
  branch: {
    name: "Main branch", phone: "042 111 222 333", province: "Punjab", city: "Lahore", fullAddress: "12 Mall Road, Gulberg",
    location: { latitude: 31.52, longitude: 74.35 }, open24h: false, openMinutes: 540, closeMinutes: 1260,
    operatingDays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], ...(over.branch || {}),
  },
  representative: { fullName: "Ayesha Khan", designation: "Managing Trustee", cnic: "35202-1234567-1", isOwner: true, ...(over.representative || {}) },
  licence: { number: "PBTA/LHR/0042", issueDate: day(-100), expiryDate: day(265), ...(over.licence || {}) },
});

async function createApp(user) {
  const r = await call(user, "POST", "/organizations/applications", { type: "bloodbank" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.application;
}

async function fillAll(user, id, over) {
  let app;
  for (const [section, data] of Object.entries(sections(over))) {
    const r = await call(user, "PUT", `/organizations/applications/${id}/sections/${section}`, { data });
    assert.equal(r.status, 200, `${section}: ${JSON.stringify(r.body)}`);
    app = r.body.application;
  }
  for (const kind of ["licence", "legal_registration", "cnic_front", "cnic_back"]) {
    const r = await call(user, "PUT", `/organizations/applications/${id}/documents/${kind}`, fileForm(kind.startsWith("cnic") ? PNG : PDF, kind.startsWith("cnic") ? "image/png" : "application/pdf"));
    assert.equal(r.status, 200, `${kind}: ${JSON.stringify(r.body)}`);
    app = r.body.application;
  }
  return app;
}

async function readyApp(user, over) {
  const app = await createApp(user);
  return fillAll(user, app.id, over);
}

// ---- F2 helpers ---------------------------------------------------------------------

let adminSeq = 0;
async function makeAdmin(role = "medical_reviewer") {
  adminSeq += 1;
  const a = await M.Admin.create({ name: `Reviewer ${adminSeq}`, email: `r${adminSeq}@staff.test`, password: "x".repeat(20), role });
  a.__admin = true;
  return a;
}

let licSeq = 0;
async function submittedApp(over = {}) {
  licSeq += 1;
  const user = await makeUser();
  const app = await readyApp(user, {
    ...over,
    licence: { number: `PBTA/LHR/${1000 + licSeq}`, ...(over.licence || {}) },
    organization: { registrationNumber: `TR-${1000 + licSeq}`, ...(over.organization || {}) },
    branch: { fullAddress: `${licSeq} Test Road`, location: { latitude: 31.4 + licSeq * 0.01, longitude: 74.2 }, ...(over.branch || {}) },
  });
  const r = await call(user, "POST", `/organizations/applications/${app.id}/submit`, { declarationAccepted: true, revision: app.revision });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { user, app: r.body.application };
}

const A = (id, rest = "") => `/admin/organization-applications/${id}${rest}`;

async function act(admin, method, url, body) {
  const r = await call(admin, method, url, body);
  return r;
}

/** Two-person approval: this admin proposes, a second admin confirms. Returns the confirm. */
async function approveFully(admin, id) {
  const r = await act(admin, "POST", A(id, "/approve"), {});
  if (r.status !== 200) return r;
  assert.equal(r.body.application.status, "in_review", "approval is only proposed by the first admin");
  return act(await makeAdmin(), "POST", A(id, "/approve/confirm"), {});
}

async function claimed(admin, over) {
  const s = await submittedApp(over);
  const r = await act(admin, "POST", A(s.app.id, "/claim"), {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { ...s, view: r.body.application };
}

async function passAllChecks(admin, id) {
  let view;
  for (const key of ["licence_details", "licence_document", "legal_registration", "representative_identity"]) {
    const r = await act(admin, "PUT", A(id, `/checks/${key}`), { result: "passed" });
    assert.equal(r.status, 200, `${key}: ${JSON.stringify(r.body)}`);
    view = r.body.application;
  }
  const r = await act(admin, "PUT", A(id, "/checks/licence_pbta"), { result: "passed", method: "pbta_website", reference: "PBTA register, 22 Dec" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.application;
}

async function passVideo(admin, id) {
  const soon = new Date(Date.now() + 60 * 1000).toISOString();
  let r = await act(admin, "POST", A(id, "/video"), { scheduledAt: soon, method: "google_meet", link: "https://meet.google.com/abc-defg-hij" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await act(admin, "POST", A(id, "/video/outcome"), {
    outcome: "passed",
    notes: "All good",
    confirmations: { originalCnic: true, originalLicence: true, identityMatched: true, atBranch: true },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.application;
}

// ---- tests ----------------------------------------------------------------------------

test("only staff with the review permission can use the review endpoints", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { user, app } = await submittedApp();
  const support = await makeAdmin("support_agent");
  const engineer = await makeAdmin("engineering_admin");
  const reviewer = await makeAdmin("medical_reviewer");
  for (const a of [support, engineer]) {
    assert.equal((await act(a, "GET", "/admin/organization-applications")).status, 403);
    assert.equal((await act(a, "GET", A(app.id))).status, 403);
    assert.equal((await act(a, "POST", A(app.id, "/claim"), {})).status, 403);
  }
  // A normal user (even the applicant) has no admin session at all.
  assert.equal((await call(user, "GET", A(app.id))).status, 401);
  const list = await act(reviewer, "GET", "/admin/organization-applications?tab=new");
  assert.equal(list.status, 200);
  assert.ok(list.body.items.some((x) => x.id === app.id));
  assert.ok(list.body.counts.new >= 1);
});

test("a reviewer claims an application; nobody else can act on it until it is released", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const r1 = await makeAdmin();
  const r2 = await makeAdmin();
  const boss = await makeAdmin("platform_admin");
  const { app, view } = await claimed(r1);
  assert.equal(view.status, "in_review");
  assert.equal(view.review.assignedName, r1.name);

  assert.equal((await act(r2, "POST", A(app.id, "/claim"), {})).body.code, "ALREADY_CLAIMED");
  assert.equal((await act(r2, "PUT", A(app.id, "/checks/licence_details"), { result: "passed" })).body.code, "NOT_ASSIGNED");
  assert.equal((await act(r2, "POST", A(app.id, "/release"), {})).body.code, "NOT_ASSIGNED");

  // A platform admin can release someone else's claim.
  const rel = await act(boss, "POST", A(app.id, "/release"), {});
  assert.equal(rel.status, 200);
  assert.equal(rel.body.application.status, "submitted");
  assert.equal((await act(r2, "POST", A(app.id, "/claim"), {})).status, 200);
});

test("two reviewers claiming at once: exactly one wins", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { app } = await submittedApp();
  const [a, b] = [await makeAdmin(), await makeAdmin()];
  const res = await Promise.all([act(a, "POST", A(app.id, "/claim"), {}), act(b, "POST", A(app.id, "/claim"), {})]);
  assert.deepEqual(res.map((r) => r.status).sort(), [200, 409]);
});

test("approval is refused until every check and the video call passed", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const admin = await makeAdmin();
  const { app, user } = await claimed(admin);
  let r = await act(admin, "POST", A(app.id, "/approve"), {});
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "NOT_READY");
  assert.ok(r.body.errors.blockers.some((b) => b.code === "VIDEO_NOT_PASSED"));

  // The PBTA check needs to say how the licence was confirmed.
  r = await act(admin, "PUT", A(app.id, "/checks/licence_pbta"), { result: "passed" });
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.method);
  // The authorization check doesn't apply to an owner.
  assert.equal((await act(admin, "PUT", A(app.id, "/checks/authorization"), { result: "passed" })).body.code, "NOT_APPLICABLE");
  // A failed check needs a note, and blocks approval.
  assert.equal((await act(admin, "PUT", A(app.id, "/checks/legal_registration"), { result: "failed" })).status, 400);

  await passAllChecks(admin, app.id);
  r = await act(admin, "POST", A(app.id, "/approve"), {});
  assert.deepEqual(r.body.errors.blockers.map((b) => b.code), ["VIDEO_NOT_PASSED"]);

  // A call in the future can't be marked passed, and a passed call needs every confirmation.
  const later = new Date(Date.now() + 2 * 86400e3).toISOString();
  await act(admin, "POST", A(app.id, "/video"), { scheduledAt: later, method: "google_meet", link: "https://meet.google.com/x" });
  r = await act(admin, "POST", A(app.id, "/video/outcome"), { outcome: "passed", confirmations: { originalCnic: true, originalLicence: true, identityMatched: true, atBranch: true } });
  assert.ok(r.body.errors.outcome);
  assert.ok(notes.some((n) => String(n.userId) === String(user._id) && /Video verification scheduled/.test(n.title)));
  await passVideo(admin, app.id);
  r = await act(admin, "POST", A(app.id, "/video/outcome"), { outcome: "passed" });
  assert.equal(r.body.code, "VIDEO_NOT_SCHEDULED");

  const before = notes.length;
  r = await approveFully(admin, app.id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.application.status, "approved");
  assert.equal(r.body.application.organizationRecord.status, "verified");
  const owner = await M.Membership.findOne({ userId: user._id });
  assert.equal(owner.status, "active");
  const branch = await M.Branch.findOne({ organizationId: owner.organizationId });
  assert.equal(branch.status, "active");
  assert.ok(notes.slice(before).some((n) => /verified/.test(n.title) && n.link === `/organization/application/${app.id}`));
  assert.ok(audits.some((a) => /Approved the blood bank/.test(a.action) && a.category === "verification"));

  // The applicant sees the decision, never the reviewer's checks or notes.
  const mine = (await call(user, "GET", `/organizations/applications/${app.id}`)).body.application;
  assert.equal(mine.status, "approved");
  assert.equal(mine.review.organizationStatus, "verified");
  assert.equal(mine.review.checks, undefined);
  assert.equal(JSON.stringify(mine).includes("All good"), false);
});

test("an authorization letter check is required when the applicant isn't the owner", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const admin = await makeAdmin();
  const user = await makeUser();
  licSeq += 1;
  const app = await readyApp(user, {
    representative: { isOwner: false },
    licence: { number: `PBTA/LHR/${1000 + licSeq}` },
    organization: { registrationNumber: `TR-${1000 + licSeq}` },
    branch: { fullAddress: `${licSeq} Agent Road`, location: { latitude: 30.1, longitude: 71.4 } },
  });
  await call(user, "PUT", `/organizations/applications/${app.id}/documents/authorization_letter`, fileForm(PDF, "application/pdf"));
  const fresh = (await call(user, "GET", `/organizations/applications/${app.id}`)).body.application;
  const s = await call(user, "POST", `/organizations/applications/${app.id}/submit`, { declarationAccepted: true, revision: fresh.revision });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  await act(admin, "POST", A(app.id, "/claim"), {});
  await passAllChecks(admin, app.id);
  await passVideo(admin, app.id);
  let r = await act(admin, "POST", A(app.id, "/approve"), {});
  assert.deepEqual(r.body.errors.blockers.map((b) => b.check), ["authorization"]);
  await act(admin, "PUT", A(app.id, "/checks/authorization"), { result: "passed" });
  r = await approveFully(admin, app.id);
  assert.equal(r.status, 200);
});

test("corrections unlock only the requested items, and resubmission re-checks everything", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const admin = await makeAdmin();
  const { app, user } = await claimed(admin);
  await passAllChecks(admin, app.id);

  let r = await act(admin, "POST", A(app.id, "/corrections"), { items: [{ section: "licence", field: "number", reason: "x" }] });
  assert.equal(r.status, 400, "a reason is required");
  r = await act(admin, "POST", A(app.id, "/corrections"), {
    items: [
      { section: "licence", field: "number", reason: "The number doesn't match the licence copy." },
      { section: "documents", field: "licence", reason: "The copy is blurry; upload a clear scan." },
    ],
    message: "Two small fixes, thank you.",
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(notes.some((n) => String(n.userId) === String(user._id) && /needs a few changes/.test(n.title)));

  let mine = (await call(user, "GET", `/organizations/applications/${app.id}`)).body.application;
  assert.equal(mine.status, "changes_requested");
  assert.equal(mine.canEdit, true);
  assert.deepEqual(mine.editableItems, [{ section: "licence", field: "number" }, { section: "documents", field: "licence" }]);
  assert.equal(mine.review.corrections[0].reason, "The number doesn't match the licence copy.");
  assert.equal(mine.review.correctionMessage, "Two small fixes, thank you.");

  // Locked items are refused; resending unchanged values is fine.
  const full = sections();
  r = await call(user, "PUT", `/organizations/applications/${app.id}/sections/organization`, { data: { ...full.organization, legalName: "Renamed" } });
  assert.equal(r.body.code, "NOT_REQUESTED");
  r = await call(user, "PUT", `/organizations/applications/${app.id}/documents/cnic_front`, fileForm(PNG, "image/png"));
  assert.equal(r.body.code, "NOT_REQUESTED");
  r = await call(user, "PUT", `/organizations/applications/${app.id}/sections/licence`, {
    data: { number: `${mine.licence.number}-B`, issueDate: mine.licence.issueDate, expiryDate: mine.licence.expiryDate },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call(user, "PUT", `/organizations/applications/${app.id}/documents/licence`, fileForm(PDF, "application/pdf"));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  mine = r.body.application;
  // The admin can't act while it's with the applicant.
  assert.equal((await act(admin, "POST", A(app.id, "/approve"), {})).body.code, "NOT_IN_REVIEW");

  r = await call(user, "POST", `/organizations/applications/${app.id}/submit`, { declarationAccepted: true, revision: mine.revision });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.application.status, "submitted");

  // Back in the queue; the licence checks are cleared, the others kept.
  const view = (await act(admin, "GET", A(app.id))).body.application;
  assert.equal(view.review.checks.licence_details.result, null);
  assert.equal(view.review.checks.licence_pbta.result, null);
  assert.equal(view.review.checks.legal_registration.result, "passed");
  const branch = await M.Branch.findById((await M.Application.findById(app.id)).branchId);
  assert.equal(branch.licence.number, `${mine.licence.number}`);
  // The replaced licence copy stays available to the reviewer.
  assert.ok(view.documents.some((d) => d.kind === "licence" && d.status === "replaced"));
  assert.ok(view.history.some((h) => h.type === "resubmitted"));
});

test("the app can resend whole sections from what it was shown while corrections are open", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const admin = await makeAdmin();
  const { app, user } = await claimed(admin);
  let r = await act(admin, "POST", A(app.id, "/corrections"), {
    items: [{ section: "branch", field: "hours", reason: "Your licence says you close at 20:00." }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const mine = (await call(user, "GET", `/organizations/applications/${app.id}`)).body.application;
  // The mobile wizard rebuilds each section from the view it was given.
  const b = mine.branch;
  const branchPayload = {
    name: b.name, phone: b.phone, province: b.province, city: b.city, fullAddress: b.fullAddress,
    location: b.location, open24h: b.open24h, openMinutes: b.openMinutes, closeMinutes: b.closeMinutes, operatingDays: b.operatingDays,
  };
  const rep = mine.representative;
  r = await call(user, "PUT", `/organizations/applications/${app.id}/sections/representative`, {
    data: { fullName: rep.fullName, designation: rep.designation, cnic: rep.cnic, isOwner: rep.isOwner },
  });
  assert.equal(r.status, 200, `unchanged representative: ${JSON.stringify(r.body)}`);
  r = await call(user, "PUT", `/organizations/applications/${app.id}/sections/branch`, { data: { ...branchPayload, phone: "042 999 888 777" } });
  assert.equal(r.body.code, "NOT_REQUESTED");
  r = await call(user, "PUT", `/organizations/applications/${app.id}/sections/branch`, { data: { ...branchPayload, closeMinutes: 1200 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.application.branch.closeMinutes, 1200);
  r = await call(user, "PUT", `/organizations/applications/${app.id}/sections/branch`, { data: { ...branchPayload, open24h: true, openMinutes: null, closeMinutes: null } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test("resubmitting a licence number another organization holds is refused", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const admin = await makeAdmin();
  const other = await submittedApp();
  const { app, user } = await claimed(admin);
  await act(admin, "POST", A(app.id, "/corrections"), { items: [{ section: "licence", field: "number", reason: "Please check the number." }] });
  const mine = (await call(user, "GET", `/organizations/applications/${app.id}`)).body.application;
  let r = await call(user, "PUT", `/organizations/applications/${app.id}/sections/licence`, {
    data: { number: other.app.licence.number, issueDate: mine.licence.issueDate, expiryDate: mine.licence.expiryDate },
  });
  assert.equal(r.status, 200);
  r = await call(user, "POST", `/organizations/applications/${app.id}/submit`, { declarationAccepted: true, revision: r.body.application.revision });
  assert.equal(r.body.code, "DUPLICATE_LICENCE");
});

test("rejection needs reasons and a note, is final, and frees the licence for a new application", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const admin = await makeAdmin();
  const { app, user } = await claimed(admin);
  let r = await act(admin, "POST", A(app.id, "/reject"), { reasons: ["made_up"], note: "short" });
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.reasons && r.body.errors.note);
  r = await act(admin, "POST", A(app.id, "/reject"), { reasons: ["licence_invalid"], note: "PBTA has no record of this licence number." });
  assert.equal(r.status, 200);
  assert.equal(r.body.application.organizationRecord.status, "rejected");
  assert.equal((await act(admin, "POST", A(app.id, "/approve"), {})).body.code, "NOT_IN_REVIEW");
  assert.equal((await act(admin, "POST", A(app.id, "/claim"), {})).body.code, "NOT_CLAIMABLE");

  const mine = (await call(user, "GET", `/organizations/applications/${app.id}`)).body.application;
  assert.equal(mine.status, "rejected");
  assert.deepEqual(mine.review.rejection.reasons, ["The licence could not be verified."]);
  assert.equal(mine.review.rejection.note, "PBTA has no record of this licence number.");
  assert.equal((await M.Membership.findOne({ userId: user._id })).status, "revoked");

  // The same licence can be used in a new application.
  const again = await readyApp(user, { licence: { number: app.licence.number }, organization: { registrationNumber: app.organization.registrationNumber }, branch: { fullAddress: "Other place", location: { latitude: 29.4, longitude: 71.7 } } });
  r = await call(user, "POST", `/organizations/applications/${again.id}/submit`, { declarationAccepted: true, revision: again.revision });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test("suspend and reinstate a verified organization; only verified counts as active", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const access = require("../services/organizations/access");
  const admin = await makeAdmin();
  const { app, user } = await claimed(admin);
  assert.equal((await act(admin, "POST", A(app.id, "/suspend"), { reason: "Not approved yet" })).body.code, "NOT_APPROVED");
  await passAllChecks(admin, app.id);
  await passVideo(admin, app.id);
  await approveFully(admin, app.id);
  const orgId = (await M.Application.findById(app.id)).organizationId;
  assert.equal(access.isOrganizationActive(await M.Organization.findById(orgId)), true);

  assert.equal((await act(admin, "POST", A(app.id, "/suspend"), { reason: "short" })).status, 400);
  let r = await act(admin, "POST", A(app.id, "/suspend"), { reason: "Complaints about unsafe storage under investigation." });
  assert.equal(r.status, 200);
  assert.equal(access.isOrganizationActive(await M.Organization.findById(orgId)), false);
  assert.equal(await access.requireActiveOrganization(orgId), null);
  const mine = (await call(user, "GET", `/organizations/applications/${app.id}`)).body.application;
  assert.equal(mine.review.organizationStatus, "suspended");
  assert.equal(mine.review.suspension.reason, "Complaints about unsafe storage under investigation.");
  const list = await act(admin, "GET", "/admin/organization-applications?tab=suspended");
  assert.ok(list.body.items.some((x) => x.id === app.id));

  r = await act(admin, "POST", A(app.id, "/reinstate"), {});
  assert.equal(r.body.code, "SAME_ADMIN", "whoever suspended doesn't reinstate");
  r = await act(await makeAdmin(), "POST", A(app.id, "/reinstate"), {});
  assert.equal(r.status, 200);
  assert.equal(r.body.application.organizationRecord.status, "verified");
});

test("licence expiry: owners are warned once, and an expired licence suspends the organization", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const review = require("../services/organizations/review");
  const admin = await makeAdmin();
  const { app } = await claimed(admin, { licence: { expiryDate: day(20) } });
  await passAllChecks(admin, app.id);
  await passVideo(admin, app.id);
  assert.equal((await approveFully(admin, app.id)).status, 200);
  const orgId = (await M.Application.findById(app.id)).organizationId;

  const before = notes.length;
  await review.runLicenceExpiry();
  await review.runLicenceExpiry();
  const warnings = notes.slice(before).filter((n) => n.link === `/organization/application/${app.id}` && /expires soon/.test(n.title));
  assert.equal(warnings.length, 1, "warned exactly once");
  assert.equal((await M.Organization.findById(orgId)).status, "verified");

  await review.runLicenceExpiry({ now: Date.now() + 25 * 86400e3 });
  const org = await M.Organization.findById(orgId);
  assert.equal(org.status, "suspended");
  assert.equal(org.suspension.code, "licence_expired");
  const review2 = require("../services/organizations/review");
  await assert.rejects(review2.reinstate(admin, app.id, {}, { now: Date.now() + 25 * 86400e3 }), /expired/);
  // After renewal (here: the licence is still valid on today's real date) it can be reinstated.
  const r = await act(admin, "POST", A(app.id, "/reinstate"), {});
  assert.equal(r.status, 200);
});

test("admins open documents only through short links, and every view is recorded", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const admin = await makeAdmin();
  const { app, view } = await claimed(admin);
  const doc = view.documents.find((d) => d.kind === "licence");
  const r = await act(admin, "GET", A(app.id, `/documents/${doc.id}/link`));
  assert.equal(r.status, 200);
  assert.equal(r.body.link.expiresInSeconds, 120);
  const v = await fetch(base + r.body.link.path);
  assert.equal(v.status, 200);
  const after = (await act(admin, "GET", A(app.id))).body.application;
  const seen = after.history.filter((h) => h.type === "document_viewed");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].actorType, "admin");
  assert.equal(seen[0].data.by, admin.name);
  // A document of another application can't be opened through this one.
  const other = await submittedApp();
  const otherDoc = (await act(admin, "GET", A(other.app.id))).body.application.documents[0];
  assert.equal((await act(admin, "GET", A(app.id, `/documents/${otherDoc.id}/link`))).status, 404);
});

test("the applicant can withdraw while in review, and drafts never reach the queue", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const admin = await makeAdmin();
  const { app, user } = await claimed(admin);
  const r = await call(user, "POST", `/organizations/applications/${app.id}/withdraw`);
  assert.equal(r.status, 200);
  assert.equal((await act(admin, "POST", A(app.id, "/approve"), {})).body.code, "NOT_IN_REVIEW");
  const draft = await createApp(await makeUser());
  assert.equal((await act(admin, "GET", A(draft.id))).status, 404);
});

// ---- public listings (legacy policy) ----------------------------------------------------

const { clear: clearCaches } = require("../utils/ttlCache");

async function publicBankIds() {
  clearCaches();
  const r = await call(null, "GET", "/forms/bloodbanks?limit=100");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const items = r.body.data || r.body.items || [];
  return items.map((b) => String(b._id || b.id));
}

async function publicBankCount() {
  clearCaches();
  return (await call(null, "GET", "/forms/directory-counts")).body.data.bloodbanks;
}

async function approvedBank(admin, over) {
  const { app, user } = await claimed(admin, over);
  await passAllChecks(admin, app.id);
  await passVideo(admin, app.id);
  const r = await approveFully(admin, app.id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const stored = await M.Application.findById(app.id);
  const bank = await M.BloodBank.findOne({ branchId: stored.branchId });
  assert.ok(bank, "approval publishes a listing");
  return { app, user, bank };
}

test("legacy blood bank listings are hidden, refuse reservations and can't be re-verified the old way", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const owner = await makeUser();
  const seeker = await makeUser();
  const admin = await makeAdmin("platform_admin");
  const base = { user: owner._id, name: "Old Bank", orgType: "Independent", timing: "9-5", category: ["A+"], address: "Somewhere" };
  const legacyVerified = await M.BloodBank.create({ ...base, isVerified: true });
  const legacyPending = await M.BloodBank.create({ ...base, isVerified: false });
  const hospital = await M.Hospital.create({
    user: owner._id, name: "City Hospital", email: "h@example.test", orgType: "Private", timing: "24/7",
    operatingDays: ["Mon"], category: ["General"], address: "Somewhere", isVerified: true,
  });
  const countBefore = await publicBankCount();

  const ids = await publicBankIds();
  assert.ok(!ids.includes(String(legacyVerified._id)), "a legacy listing is hidden even if it was verified before");
  assert.ok(!ids.includes(String(legacyPending._id)));
  for (const b of [legacyVerified, legacyPending]) {
    const r = await call(seeker, "POST", "/reservations-test", { bankId: String(b._id), bloodGroup: "A+", units: 1 });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "BANK_NOT_VERIFIED");
  }
  // The record itself is untouched.
  assert.equal((await M.BloodBank.findById(legacyVerified._id)).isVerified, true);

  // The owner sees why it's hidden; the old form no longer creates blood banks.
  const mine = await call(owner, "GET", "/forms/get-bloodbank-data");
  const row = mine.body.data.find((b) => String(b._id) === String(legacyVerified._id));
  assert.equal(row.isLegacy, true);
  assert.equal(row.isPublic, false);
  assert.match(row.legacyNotice, /register again under Other Services/);
  const reg = await call(owner, "POST", "/forms/bloodbank-register", { ...base });
  assert.equal(reg.status, 410);
  assert.equal(reg.body.code, "USE_ORGANIZATION_REGISTRATION");

  // Admin tools can't make a legacy blood bank public.
  let r = await call(admin, "POST", `/admin/verification-queue/bloodbanks/${legacyPending._id}/approve`, {});
  assert.equal(r.body.code, "BLOOD_BANK_REVIEW_REQUIRED");
  const queue = await call(admin, "GET", "/admin/verification-queue");
  assert.ok(!queue.body.queue.some((x) => x.directoryType === "bloodbanks"), "blood banks left the old queue");
  r = await call(admin, "PUT", `/admin/directories/bloodbanks/${legacyPending._id}`, { isVerified: true });
  assert.equal(r.body.code, "LEGACY_BLOOD_BANK");
  r = await call(admin, "POST", `/admin/directories/bloodbanks/${legacyPending._id}/restore`, {});
  assert.equal(r.body.code, "LEGACY_BLOOD_BANK");
  r = await call(admin, "POST", "/admin/directories/bloodbanks/bulk", { ids: [String(legacyPending._id)], action: "verify" });
  assert.equal(r.body.code, "BLOOD_BANK_REVIEW_REQUIRED");
  assert.equal((await M.BloodBank.findById(legacyPending._id)).isVerified, false);
  assert.equal(await publicBankCount(), countBefore);

  // Other service categories are unaffected.
  clearCaches();
  const hs = await call(null, "GET", "/forms/hospitals?limit=100");
  const items = hs.body.data || hs.body.items || [];
  assert.ok(items.some((h) => String(h._id || h.id) === String(hospital._id)), "verified hospitals still listed");
});

test("approval publishes the blood bank; suspension, expiry and reinstatement follow it", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const review = require("../services/organizations/review");
  const admin = await makeAdmin("platform_admin");
  const seeker = await makeUser();
  const { app, user, bank } = await approvedBank(admin, { licence: { expiryDate: day(20) } });
  assert.equal(String(bank.user), String(user._id));
  assert.equal(bank.name, "City BB");
  assert.equal(bank.timing, "09:00 to 21:00");
  assert.ok((await publicBankIds()).includes(String(bank._id)));
  let r = await call(seeker, "POST", "/reservations-test", { bankId: String(bank._id), bloodGroup: "A+", units: 1 });
  assert.equal(r.status, 201, JSON.stringify(r.body));

  // The owner manages stock; verified details and deletion are locked.
  r = await call(user, "PUT", `/forms/update-bloodbank/${bank._id}`, { name: "Renamed" });
  assert.equal(r.body.code, "MANAGED_BY_ORGANIZATION");
  r = await call(user, "PUT", `/forms/update-bloodbank/${bank._id}`, { stock: [{ bloodGroup: "A+", level: "high" }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call(user, "DELETE", `/forms/delete-bloodbank/${bank._id}`);
  assert.equal(r.body.code, "MANAGED_BY_ORGANIZATION");
  // ...and Directories can't suspend or verify it behind the review's back.
  r = await call(admin, "POST", `/admin/directories/bloodbanks/${bank._id}/suspend`, { reason: "Testing" });
  assert.equal(r.body.code, "MANAGED_BY_ORGANIZATION");

  // Suspended from the review page: hidden and refusing reservations at once.
  r = await act(admin, "POST", A(app.id, "/suspend"), { reason: "Complaints about storage under investigation." });
  assert.equal(r.status, 200);
  assert.ok(!(await publicBankIds()).includes(String(bank._id)));
  r = await call(seeker, "POST", "/reservations-test", { bankId: String(bank._id), bloodGroup: "B+", units: 1 });
  assert.equal(r.body.code, "BANK_NOT_VERIFIED");
  assert.equal((await M.BloodBank.findById(bank._id)).suspendReason, "Complaints about storage under investigation.");

  r = await act(await makeAdmin(), "POST", A(app.id, "/reinstate"), {});
  assert.equal(r.status, 200);
  assert.ok((await publicBankIds()).includes(String(bank._id)));

  // Licence expiry hides it again.
  await review.runLicenceExpiry({ now: Date.now() + 25 * 86400e3 });
  assert.ok(!(await publicBankIds()).includes(String(bank._id)));
  assert.equal((await M.BloodBank.findById(bank._id)).isSuspended, true);
  // Only one listing per branch, however often it syncs.
  assert.equal(await M.BloodBank.countDocuments({ branchId: bank.branchId }), 1);
});

test("a listing lost to a failed sync is repaired by the daily job", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const review = require("../services/organizations/review");
  const admin = await makeAdmin("platform_admin");
  const { bank } = await approvedBank(admin);
  await M.BloodBank.deleteOne({ _id: bank._id });
  await review.runLicenceExpiry();
  const again = await M.BloodBank.findOne({ branchId: bank.branchId });
  assert.ok(again);
  assert.ok((await publicBankIds()).includes(String(again._id)));
});
