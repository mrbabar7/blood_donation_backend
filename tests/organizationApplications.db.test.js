// Feature F1: Blood Bank registration applications, end to end over HTTP on a real
// MongoDB (mongodb-memory-server). Covers ownership, draft save and resume, private
// documents, submission, duplicates (including a submit race), withdrawal, discard and
// account closure. Files go to an in-memory store, so nothing leaves the machine.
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

test.before(async () => {
  try {
    const { MongoMemoryReplSet } = require("mongodb-memory-server-core");
    mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  } catch (err) {
    skipReason = `real MongoDB unavailable: ${(err && err.message) || err}`.slice(0, 200);
    return;
  }
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "orgapps" });
  M = {
    User: require("../models/userMode"),
    Application: require("../models/organizationApplicationModel"),
    Organization: require("../models/organizationModel"),
    Branch: require("../models/organizationBranchModel"),
    Membership: require("../models/organizationMembershipModel"),
    Document: require("../models/organizationDocumentModel"),
    Event: require("../models/organizationEventModel"),
  };
  for (const m of Object.values(M)) await m.syncIndexes();
  injectAuth();
  const storage = require("../services/organizations/documentStorage");
  store = storage.createMemoryDocumentStorage();
  storage.setDocumentStorage(store);
  const express = require("express");
  const app = express();
  app.use(express.json());
  app.use("/organizations", require("../routes/organizationRouter"));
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
  if (user) headers["x-test-user"] = String(user._id);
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
  services: { components: ["whole_blood", "red_cells"] },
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

const skipIfNoDb = (t) => {
  if (skipReason) { t.skip(skipReason); return true; }
  return false;
};

// ---- tests ------------------------------------------------------------------------

test("config is public and says Punjab, Blood Bank, Ambulance and Hospital are open", async (t) => {
  if (skipIfNoDb(t)) return;
  const r = await call(null, "GET", "/organizations/config");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.config.openTypes, ["bloodbank", "ambulance", "hospital"]);
  assert.deepEqual(r.body.config.provinces.filter((p) => p.enabled).map((p) => p.name), ["Punjab"]);
});

test("only signed-in, verified people can start; only open types; at most 3 open applications", async (t) => {
  if (skipIfNoDb(t)) return;
  assert.equal((await call(null, "POST", "/organizations/applications", { type: "bloodbank" })).status, 401);
  const unverified = await makeUser({ isVerified: false });
  const r1 = await call(unverified, "POST", "/organizations/applications", { type: "bloodbank" });
  assert.equal(r1.status, 403);
  assert.equal(r1.body.code, "ACCOUNT_NOT_VERIFIED");
  const u = await makeUser();
  assert.equal((await call(u, "POST", "/organizations/applications", { type: "pharmacy" })).body.code, "BAD_TYPE");
  for (let i = 0; i < 3; i++) await createApp(u);
  const r4 = await call(u, "POST", "/organizations/applications", { type: "bloodbank" });
  assert.equal(r4.status, 409);
  assert.equal(r4.body.code, "TOO_MANY_OPEN");
});

test("a branch's city must be on the list of its province; a stored one stays valid", async (t) => {
  if (skipIfNoDb(t)) return;
  const u = await makeUser();
  const app = await createApp(u);
  const put = (data) => call(u, "PUT", `/organizations/applications/${app.id}/sections/branch`, { data });
  const bad = await put({ province: "Punjab", city: "Karachi" });
  assert.equal(bad.status, 400);
  assert.match(bad.body.errors.city, /Punjab/);
  assert.equal((await put({ province: "Punjab" })).status, 200, "a draft may still be without a city");
  const ok = await put({ city: "renala khurd" });
  assert.equal(ok.body.application.branch.city, "Renala Khurd");
  await M.Application.updateOne({ _id: app.id }, { $set: { "branch.city": "Old Name" } });
  assert.equal((await put({ province: "Punjab", city: "Old Name", fullAddress: "12 Mall Road" })).status, 200);
});

test("a draft saves section by section, resumes later, and lists what is still missing", async (t) => {
  if (skipIfNoDb(t)) return;
  const u = await makeUser();
  const app = await createApp(u);
  assert.equal(app.status, "draft");
  assert.equal(app.canSubmit, false);
  const before = app.missing.length;

  const saved = await call(u, "PUT", `/organizations/applications/${app.id}/sections/organization`, { data: { legalName: "City Blood Bank", legalForm: "" } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.application.missing.length, before - 1);

  // "Resume": a fresh read returns what was saved.
  const again = await call(u, "GET", `/organizations/applications/${app.id}`);
  assert.equal(again.body.application.organization.legalName, "City Blood Bank");
  const list = await call(u, "GET", "/organizations/applications");
  assert.equal(list.body.applications[0].id, app.id);
});

test("invalid values are refused with field messages, and drafts are never half-written", async (t) => {
  if (skipIfNoDb(t)) return;
  const u = await makeUser();
  const app = await createApp(u);
  const url = `/organizations/applications/${app.id}/sections`;
  const bad = await call(u, "PUT", `${url}/representative`, { data: { fullName: "Ali Raza", cnic: "123" } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.errors.cnic, /13-digit/);
  const stored = await call(u, "GET", `/organizations/applications/${app.id}`);
  assert.equal(stored.body.application.representative.fullName, "", "nothing from a refused save is stored");

  const sindh = await call(u, "PUT", `${url}/branch`, { data: { province: "Sindh" } });
  assert.match(sindh.body.errors.province, /isn't available in Sindh yet/);

  await call(u, "PUT", `${url}/branch`, { data: { province: "Punjab" } });
  const expired = await call(u, "PUT", `${url}/licence`, { data: { expiryDate: day(-1) } });
  assert.match(expired.body.errors.expiryDate, /expired/);
  const future = await call(u, "PUT", `${url}/licence`, { data: { issueDate: day(3) } });
  assert.match(future.body.errors.issueDate, /future/);
  const wrongAuthority = await call(u, "PUT", `${url}/licence`, { data: { authorityCode: "DRAP" } });
  assert.match(wrongAuthority.body.errors.authorityCode, /Punjab Blood Transfusion Authority/);
  const ok = await call(u, "PUT", `${url}/licence`, { data: { number: "PBTA-9", authorityCode: "PBTA" } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.application.licence.authority, { code: "PBTA", name: "Punjab Blood Transfusion Authority" });
  assert.equal((await call(u, "PUT", `${url}/nonsense`, { data: {} })).body.code, "BAD_SECTION");
});

test("an older screen can't overwrite a newer save", async (t) => {
  if (skipIfNoDb(t)) return;
  const u = await makeUser();
  const app = await createApp(u);
  const url = `/organizations/applications/${app.id}/sections/organization`;
  const first = await call(u, "PUT", url, { data: { legalName: "First Name" }, revision: app.revision });
  assert.equal(first.status, 200);
  const stale = await call(u, "PUT", url, { data: { legalName: "Old Screen" }, revision: app.revision });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "STALE");
});

test("nobody else can see, change, upload to or open another person's application", async (t) => {
  if (skipIfNoDb(t)) return;
  const owner = await makeUser();
  const other = await makeUser();
  const app = await readyApp(owner);
  const doc = app.documents[0];
  const base = `/organizations/applications/${app.id}`;
  for (const [method, url, body] of [
    ["GET", base],
    ["PUT", `${base}/sections/organization`, { data: { legalName: "Hijack" } }],
    ["PUT", `${base}/documents/licence`, fileForm(PDF, "application/pdf")],
    ["DELETE", `${base}/documents/${doc.id}`],
    ["GET", `${base}/documents/${doc.id}/link`],
    ["POST", `${base}/submit`, { declarationAccepted: true }],
    ["POST", `${base}/withdraw`],
    ["DELETE", base],
  ]) {
    const r = await call(other, method, url, body);
    assert.equal(r.status, 404, `${method} ${url}`);
  }
  assert.equal((await call(other, "GET", "/organizations/applications")).body.applications.length, 0);
});

test("documents: content-checked types, 10 MB limit, private storage, one current file per kind", async (t) => {
  if (skipIfNoDb(t)) return;
  const u = await makeUser();
  const app = await createApp(u);
  const url = `/organizations/applications/${app.id}/documents`;
  const startFiles = store.files.size;

  const fake = await call(u, "PUT", `${url}/licence`, fileForm(Buffer.from("not really a pdf"), "application/pdf"));
  assert.equal(fake.status, 400);
  assert.equal(fake.body.code, "BAD_FILE_TYPE");
  const big = await call(u, "PUT", `${url}/licence`, fileForm(Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]), "application/pdf"));
  assert.equal(big.status, 413);
  assert.equal((await call(u, "PUT", `${url}/passport`, fileForm(PDF, "application/pdf"))).body.code, "BAD_KIND");

  const first = await call(u, "PUT", `${url}/licence`, fileForm(PDF, "application/pdf", "licence.pdf"));
  assert.equal(first.status, 200);
  const doc1 = first.body.application.documents[0];
  assert.equal(doc1.kind, "licence");
  assert.equal(doc1.originalName, "licence.pdf");
  assert.ok(!("url" in doc1) && !("storage" in doc1), "the view never carries a file address");
  assert.equal(store.files.size, startFiles + 1);

  const second = await call(u, "PUT", `${url}/licence`, fileForm(PDF, "application/pdf", "licence-v2.pdf"));
  const docs = second.body.application.documents;
  assert.equal(docs.length, 1);
  assert.equal(docs[0].originalName, "licence-v2.pdf");
  assert.equal(store.files.size, startFiles + 1, "the replaced file is deleted");
  assert.equal(await M.Document.countDocuments({ applicationId: app.id, kind: "licence", status: "replaced" }), 1);

  const link = await call(u, "GET", `${url}/${docs[0].id}/link`);
  assert.equal(link.status, 200);
  assert.match(link.body.link.url, /\/organizations\/document-view\/[A-Za-z0-9_-]{40,}$/);
  assert.equal(link.body.link.expiresInSeconds, 120);
  assert.ok(!/memory:|cloudinary/.test(link.body.link.url), "the storage address never leaves the server");
  // The viewer streams the file, uncached, to the first device that opens it.
  const viewUrl = base + link.body.link.path;
  let v = await fetch(viewUrl, { headers: { "user-agent": "phone-A" } });
  assert.equal(v.status, 200);
  assert.equal(v.headers.get("content-type"), "application/pdf");
  assert.match(v.headers.get("cache-control"), /no-store/);
  assert.ok(Buffer.from(await v.arrayBuffer()).equals(PDF));
  v = await fetch(viewUrl, { headers: { "user-agent": "phone-A" } });
  assert.equal(v.status, 200, "the same device may reopen it briefly");
  v = await fetch(viewUrl, { headers: { "user-agent": "someone-else" } });
  assert.equal(v.status, 410, "a forwarded link doesn't open elsewhere");
  assert.equal((await fetch(base + "/organizations/document-view/not-a-token")).status, 404);
  assert.equal(await M.Event.countDocuments({ applicationId: app.id, type: "document_viewed" }), 1, "opening a document is logged");
  assert.equal((await call(u, "GET", `${url}/${docs[0].id}/link?preview=1`)).status, 200);
  assert.equal(await M.Event.countDocuments({ applicationId: app.id, type: "document_viewed" }), 1, "the small picture in their own form is not");

  const removed = await call(u, "DELETE", `${url}/${docs[0].id}`);
  assert.equal(removed.body.application.documents.length, 0);
  assert.equal(store.files.size, startFiles);
});

test("submit needs the declaration and a complete application, then creates the organization for review", async (t) => {
  if (skipIfNoDb(t)) return;
  const u = await makeUser();
  const empty = await createApp(u);
  const inc = await call(u, "POST", `/organizations/applications/${empty.id}/submit`, { declarationAccepted: true });
  assert.equal(inc.status, 400);
  assert.equal(inc.body.code, "INCOMPLETE");
  assert.ok(inc.body.errors.missing.length > 5);

  const app = await fillAll(u, empty.id);
  assert.deepEqual(app.missing, []);
  assert.equal(app.canSubmit, true);
  const noDecl = await call(u, "POST", `/organizations/applications/${app.id}/submit`, {});
  assert.equal(noDecl.body.code, "DECLARATION_REQUIRED");

  const ok = await call(u, "POST", `/organizations/applications/${app.id}/submit`, { declarationAccepted: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const sub = ok.body.application;
  assert.equal(sub.status, "submitted");
  assert.equal(sub.canEdit, false);
  assert.equal(sub.canWithdraw, true);
  assert.ok(!("reviewFlags" in sub));

  const stored = await M.Application.findById(app.id).lean();
  const org = await M.Organization.findById(stored.organizationId).lean();
  assert.equal(org.status, "under_review");
  assert.equal(org.type, "bloodbank");
  const branch = await M.Branch.findById(stored.branchId).lean();
  assert.equal(branch.isMain, true);
  assert.deepEqual(
    { code: branch.licence.authorityCode, key: branch.licence.key },
    { code: "PBTA", key: "PBTA:PBTALHR0042" },
  );
  const m = await M.Membership.findOne({ organizationId: org._id }).lean();
  assert.deepEqual({ user: String(m.userId), role: m.role, status: m.status }, { user: String(u._id), role: "owner", status: "pending" });

  // Submitted applications are locked.
  assert.equal((await call(u, "PUT", `/organizations/applications/${app.id}/sections/organization`, { data: { legalName: "Changed" } })).body.code, "NOT_EDITABLE");
  assert.equal((await call(u, "PUT", `/organizations/applications/${app.id}/documents/licence`, fileForm(PDF, "application/pdf"))).body.code, "NOT_EDITABLE");
  assert.equal((await call(u, "DELETE", `/organizations/applications/${app.id}`)).body.code, "NOT_EDITABLE");
  assert.ok(await M.Event.exists({ applicationId: app.id, type: "submitted" }));
});

test("an authorization letter is required when the representative isn't the owner", async (t) => {
  if (skipIfNoDb(t)) return;
  const u = await makeUser();
  const app = await readyApp(u, { representative: { isOwner: false }, licence: { number: "PBTA-AUTH-1" }, organization: { registrationNumber: "TR-AUTH-1" } });
  assert.deepEqual(app.missing.map((x) => x.field), ["authorization_letter"]);
  const r = await call(u, "PUT", `/organizations/applications/${app.id}/documents/authorization_letter`, fileForm(PDF, "application/pdf"));
  assert.deepEqual(r.body.application.missing, []);
});

test("duplicates: the same licence (any spelling) or registration can't be submitted twice", async (t) => {
  if (skipIfNoDb(t)) return;
  const a = await makeUser();
  const b = await makeUser();
  const first = await readyApp(a, { licence: { number: "PBTA-DUP-7" }, organization: { registrationNumber: "REG-DUP-7" } });
  assert.equal((await call(a, "POST", `/organizations/applications/${first.id}/submit`, { declarationAccepted: true })).status, 200);

  const sameLicence = await readyApp(b, { licence: { number: "pbta dup 7" }, organization: { registrationNumber: "REG-OTHER-1" } });
  const r1 = await call(b, "POST", `/organizations/applications/${sameLicence.id}/submit`, { declarationAccepted: true });
  assert.equal(r1.status, 409);
  assert.equal(r1.body.code, "DUPLICATE_LICENCE");

  const sameReg = await readyApp(b, { licence: { number: "PBTA-NEW-8" }, organization: { registrationNumber: "reg/dup/7" } });
  const r2 = await call(b, "POST", `/organizations/applications/${sameReg.id}/submit`, { declarationAccepted: true });
  assert.equal(r2.body.code, "DUPLICATE_ORGANIZATION");
  // Nothing half-created is left behind by the refused submissions.
  assert.equal(await M.Organization.countDocuments({ legalName: "City Blood Bank", createdBy: b._id }), 0);
});

test("race: two applications with one licence submitted at the same moment, exactly one wins", async (t) => {
  if (skipIfNoDb(t)) return;
  const a = await makeUser();
  const b = await makeUser();
  const appA = await readyApp(a, { licence: { number: "PBTA-RACE-1" }, organization: { registrationNumber: "REG-RACE-A" } });
  const appB = await readyApp(b, { licence: { number: "PBTA-RACE-1" }, organization: { registrationNumber: "REG-RACE-B" } });
  const [r1, r2] = await Promise.all([
    call(a, "POST", `/organizations/applications/${appA.id}/submit`, { declarationAccepted: true }),
    call(b, "POST", `/organizations/applications/${appB.id}/submit`, { declarationAccepted: true }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
  assert.equal(await M.Branch.countDocuments({ "licence.key": "PBTA:PBTARACE1", dedupeActive: true }), 1);
  assert.equal(await M.Organization.countDocuments({ registrationKey: { $in: ["trust:REGRACEA", "trust:REGRACEB"] } }), 1);
});

test("same address as another branch is flagged for the reviewer, not shown to the applicant", async (t) => {
  if (skipIfNoDb(t)) return;
  const a = await makeUser();
  const b = await makeUser();
  const one = await readyApp(a, { licence: { number: "PBTA-ADDR-1" }, organization: { registrationNumber: "REG-ADDR-1" }, branch: { fullAddress: "5 Jail Road", location: { latitude: 31.54, longitude: 74.33 } } });
  await call(a, "POST", `/organizations/applications/${one.id}/submit`, { declarationAccepted: true });
  const two = await readyApp(b, { licence: { number: "PBTA-ADDR-2" }, organization: { registrationNumber: "REG-ADDR-2" }, branch: { fullAddress: "5, Jail Road", location: { latitude: 31.54005, longitude: 74.33005 } } });
  const r = await call(b, "POST", `/organizations/applications/${two.id}/submit`, { declarationAccepted: true });
  assert.equal(r.status, 200);
  assert.ok(!("reviewFlags" in r.body.application));
  const stored = await M.Application.findById(two.id).lean();
  assert.deepEqual(stored.reviewFlags.map((f) => f.code), ["SAME_ADDRESS"]);
});

test("withdrawing frees the licence, ends the organization and revokes the pending membership", async (t) => {
  if (skipIfNoDb(t)) return;
  const a = await makeUser();
  const app = await readyApp(a, { licence: { number: "PBTA-WD-1" }, organization: { registrationNumber: "REG-WD-1" } });
  assert.equal((await call(a, "POST", `/organizations/applications/${app.id}/withdraw`)).body.code, "NOT_WITHDRAWABLE");
  await call(a, "POST", `/organizations/applications/${app.id}/submit`, { declarationAccepted: true });
  const w = await call(a, "POST", `/organizations/applications/${app.id}/withdraw`);
  assert.equal(w.status, 200);
  assert.equal(w.body.application.status, "withdrawn");
  const stored = await M.Application.findById(app.id).lean();
  assert.equal((await M.Organization.findById(stored.organizationId).lean()).status, "withdrawn");
  assert.equal((await M.Membership.findOne({ organizationId: stored.organizationId }).lean()).status, "revoked");

  const b = await makeUser();
  const again = await readyApp(b, { licence: { number: "PBTA-WD-1" }, organization: { registrationNumber: "REG-WD-1" } });
  assert.equal((await call(b, "POST", `/organizations/applications/${again.id}/submit`, { declarationAccepted: true })).status, 200);
});

test("discarding a draft deletes it and its files", async (t) => {
  if (skipIfNoDb(t)) return;
  const u = await makeUser();
  const app = await createApp(u);
  await call(u, "PUT", `/organizations/applications/${app.id}/documents/licence`, fileForm(PDF, "application/pdf"));
  const filesBefore = store.files.size;
  const r = await call(u, "DELETE", `/organizations/applications/${app.id}`);
  assert.equal(r.status, 200);
  assert.equal(await M.Application.countDocuments({ _id: app.id }), 0);
  assert.equal(store.files.size, filesBefore - 1);
});

test("account deletion: drafts are deleted with their files, submitted applications are withdrawn", async (t) => {
  if (skipIfNoDb(t)) return;
  const u = await makeUser();
  const draft = await createApp(u);
  await call(u, "PUT", `/organizations/applications/${draft.id}/documents/licence`, fileForm(PDF, "application/pdf"));
  const sub = await readyApp(u, { licence: { number: "PBTA-DEL-1" }, organization: { registrationNumber: "REG-DEL-1" } });
  await call(u, "POST", `/organizations/applications/${sub.id}/submit`, { declarationAccepted: true });

  const { closeForAccount } = require("../services/organizations/applications");
  const out = await closeForAccount(u._id);
  assert.equal(out.closed, 2);
  assert.equal(await M.Application.countDocuments({ _id: draft.id }), 0);
  assert.equal((await M.Application.findById(sub.id).lean()).status, "withdrawn");
  assert.equal(await M.Document.countDocuments({ applicationId: draft.id, status: "current" }), 0);
  assert.equal(await M.Branch.countDocuments({ "licence.key": "PBTA:PBTADEL1", dedupeActive: true }), 0);
});

test("a file the storage can't read is refused as a bad file; a storage problem is not", async () => {
  const cloudinary = require("cloudinary").v2;
  const { createCloudinaryDocumentStorage } = require("../services/organizations/documentStorage");
  const real = cloudinary.uploader.upload_stream;
  const keys = ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"];
  const before = keys.map((k) => process.env[k]);
  keys.forEach((k) => { process.env[k] = "test"; });
  const answer = (error) => { cloudinary.uploader.upload_stream = (_o, done) => ({ end: () => done(error) }); };
  try {
    const store = createCloudinaryDocumentStorage();
    answer({ http_code: 400, message: "Invalid image file" });
    await assert.rejects(store.save({ buffer: Buffer.from("x") }, { ext: "jpg" }), (e) => e.status === 400 && e.code === "BAD_FILE" && /choose another file/.test(e.message));
    answer({ http_code: 500, message: "Server error" });
    await assert.rejects(store.save({ buffer: Buffer.from("x") }, { ext: "jpg" }), (e) => e.code !== "BAD_FILE");
  } finally {
    cloudinary.uploader.upload_stream = real;
    keys.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; });
  }
});
