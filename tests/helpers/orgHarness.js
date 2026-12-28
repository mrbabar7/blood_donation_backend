// Shared harness for organization tests on a real MongoDB (mongodb-memory-server).
// Real routers and permission checks; the user and admin sessions are stubbed (named in
// headers). Files go to an in-memory store. Notifications and audit entries from the
// organization services are captured in `notes` and `audits`.
//
// Usage: const h = require("./helpers/orgHarness")({ dbName: "x" });  then h.call(...), etc.
// When MongoDB can't start, h.skipReason is set and tests skip with that reason.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

module.exports = function orgHarness({ dbName = "orgtest", twoPerson = false, replicaSet = true } = {}) {
  const h = { M: {}, notes: [], audits: [], skipReason: null, base: "", store: null };
  let mongod = null;
  let mongoose = null;
  let server = null;

  function injectAuth() {
    const id = require.resolve(path.join(__dirname, "..", "..", "middlewares/authMiddleware.js"));
    const protect = async (req, res, next) => {
      const uid = req.headers["x-test-user"];
      const user = uid ? await h.M.User.findById(uid) : null;
      if (!user) return res.status(401).json({ success: false, message: "No token found, authorization denied" });
      req.user = user;
      next();
    };
    require.cache[id] = { id, filename: id, loaded: true, exports: { protect, optionalProtect: protect } };
  }

  function injectAdminAuth() {
    const id = require.resolve(path.join(__dirname, "..", "..", "middlewares/adminAuthMiddleware.js"));
    const { roleHasPermission } = require("../../config/adminPermissions");
    const protectAdmin = async (req, res, next) => {
      const aid = req.headers["x-test-admin"];
      const admin = aid ? await h.M.Admin.findById(aid) : null;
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
      // Blood banks need transactions, which need a replica set; one server is enough.
      const { MongoMemoryServer, MongoMemoryReplSet } = require("mongodb-memory-server-core");
      mongod = replicaSet ? await MongoMemoryReplSet.create({ replSet: { count: 1, args: ["--setParameter", "enableTestCommands=1"] } }) : await MongoMemoryServer.create();
    } catch (err) {
      h.skipReason = `real MongoDB unavailable: ${(err && err.message) || err}`.slice(0, 200);
      return;
    }
    mongoose = require("mongoose");
    await mongoose.connect(mongod.getUri(), { dbName });
    h.M = {
      User: require("../../models/userMode"),
      Application: require("../../models/organizationApplicationModel"),
      Organization: require("../../models/organizationModel"),
      Branch: require("../../models/organizationBranchModel"),
      Membership: require("../../models/organizationMembershipModel"),
      Document: require("../../models/organizationDocumentModel"),
      Event: require("../../models/organizationEventModel"),
      Request: require("../../models/organizationRequestModel"),
      Token: require("../../models/organizationDocumentTokenModel"),
      Admin: require("../../models/adminModel"),
      BloodBank: require("../../models/bankModel"),
      Hospital: require("../../models/hospitalModel"),
      Activity: require("../../models/organizationActivityModel"),
      Invitation: require("../../models/organizationInvitationModel"),
      Notification: require("../../models/notificationModel"),
      Ambulance: require("../../models/ambulanceModel"),
      Vehicle: require("../../models/ambulanceVehicleModel"),
      Trip: require("../../models/ambulanceTripModel"),
      Hospital: require("../../models/hospitalModel"),
      Department: require("../../models/hospitalDepartmentModel"),
      Availability: require("../../models/hospitalAvailabilityModel"),
      CareRequest: require("../../models/hospitalCareRequestModel"),
      Conversation: require("../../models/conversationModel"),
      ConvMessage: require("../../models/conversationMessageModel"),
      OrgBlock: require("../../models/organizationBlockModel"),
      ConvReport: require("../../models/conversationReportModel"),
      ChatState: require("../../models/chatStateModel"),
      Block: require("../../models/blockModel"),
      ChatMessage: require("../../models/messageModel"),
      ChatFlag: require("../../models/chatModerationModels").ChatFlag,
    };
    for (const m of Object.values(h.M)) await m.syncIndexes();
    // Its collection is prepared by services/bloodBank/setup.js, not here.
    h.M.BloodRequest = require("../../models/bloodBankRequestModel");
    injectAuth();
    injectAdminAuth();
    const capture = async (n) => { h.notes.push(n); };
    const auditCapture = async (a) => { h.audits.push(a); };
    require("../../services/organizations/team").setNotifier(capture);
    require("../../services/organizations/trips").setNotifier(capture);
    require("../../services/bloodBank/alerts").setSender(async (n) => { h.notes.push(n); return true; });
    require("../../services/organizations/careRequests").setNotifier(capture);
    require("../../services/organizations/hospitalOversight").setAuditWriter(auditCapture);
    require("../../services/organizations/oversight").setAuditWriter(auditCapture);
    require("../../services/organizations/ambulanceOversight").setAuditWriter(auditCapture);
    require("../../services/organizations/branchPause").setAuditWriter(auditCapture);
    for (const svc of ["review", "requests"]) {
      const s = require(`../../services/organizations/${svc}`);
      s.setNotifier(capture);
      s.setAuditWriter(auditCapture);
    }
    const storage = require("../../services/organizations/documentStorage");
    h.store = storage.createMemoryDocumentStorage();
    storage.setDocumentStorage(h.store);
    h.emits = [];
    const conv = require("../../services/chat/conversations");
    conv.setHooks({ emit: (userId, event, payload) => h.emits.push({ userId: String(userId), event, payload }), notify: capture, storage: h.store });
    conv.setAuditWriter(auditCapture);
    // The shared chat: who is connected and what is on screen, and every push, are set or
    // captured by the tests.
    h.online = new Set();
    h.viewing = new Set();
    h.pushes = [];
    require("../../services/chat/live").setLive({
      emit: (userId, event, payload) => h.emits.push({ userId: String(userId), event, payload: JSON.parse(JSON.stringify(payload)) }),
      isConnected: async (userId) => h.online.has(String(userId)),
      isViewing: async (userId, key) => h.viewing.has(`${userId}:${key}`),
    });
    require("../../services/chat/push").setSenders({ fcm: async (m) => h.pushes.push(m), expo: async (token, m) => { h.pushes.push({ expo: token, ...m }); return { sent: true }; } });
    const express = require("express");
    const app = express();
    app.use(express.json());
    app.use("/organizations", require("../../routes/organizationRouter"));
    app.use("/admin", require("../../routes/adminRouter"));
    app.use("/forms", require("../../routes/formRouter"));
    app.use("/blood-requests", require("../../routes/bloodRequestRouter"));
    app.use("/conversations", require("../../routes/conversationRouter"));
    app.use("/chats", require("../../routes/chatsRouter"));
    // Reporting a donor or seeker chat message (the rest of /chat needs the socket server).
    app.post("/chat/:requestId/messages/:messageId/report", require("../../middlewares/authMiddleware").protect, require("../../controllers/chatReportController").reportMessage);
    app.get("/chat/:requestId/image/:key", require("../../middlewares/authMiddleware").protect, require("../../controllers/chatImageController").getImage);
    app.post("/chat/:requestId/messages", require("../../middlewares/authMiddleware").protect, require("../../controllers/chatController").sendMessage);
    app.get("/chat/:requestId/messages", require("../../middlewares/authMiddleware").protect, require("../../controllers/chatController").getMessages);
    app.get("/chat/conversations", require("../../middlewares/authMiddleware").protect, require("../../controllers/chatController").getConversations);
    app.get("/calls/history", require("../../middlewares/authMiddleware").protect, require("../../controllers/callController").getCallHistory);
    app.delete("/donors/delete-account", require("../../middlewares/authMiddleware").protect, require("../../controllers/donor&seekerController/deleteAccount").deleteAccount);
    app.delete("/user/delete-account", require("../../middlewares/authMiddleware").protect, require("../../controllers/accountController/userController").deleteAccount);
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    h.base = `http://127.0.0.1:${server.address().port}`;
  });

  test.after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (mongoose) await mongoose.disconnect();
    if (mongod) await mongod.stop();
  });

  let seq = 0;
  h.makeUser = async (over = {}) => {
    seq += 1;
    return h.M.User.create({ name: `User ${seq}`, email: `u${seq}@example.test`, phone: `0300${String(1000000 + seq)}`, isVerified: true, ...over });
  };

  let adminSeq = 0;
  h.makeAdmin = async (role = "medical_reviewer", over = {}) => {
    adminSeq += 1;
    const a = await h.M.Admin.create({ name: `Reviewer ${adminSeq}`, email: `r${adminSeq}@staff.test`, password: "x".repeat(20), role, ...over });
    a.__admin = true;
    return a;
  };

  h.call = async (who, method, url, body, headers = {}) => {
    if (who && who.__admin) headers["x-test-admin"] = String(who._id);
    else if (who) headers["x-test-user"] = String(who._id);
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(h.base + url, { method, headers, body: payload });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };

  h.PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n%%EOF\n");
  h.PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  h.fileForm = (buffer, type, name = "doc.pdf") => {
    const fd = new FormData();
    fd.append("file", new Blob([buffer], { type }), name);
    return fd;
  };
  h.day = (offsetDays) => new Date(Date.now() + 5 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10);

  let licSeq = 0;
  h.sections = (over = {}) => {
    licSeq += 1;
    return {
      organization: { legalName: "City Blood Bank", tradingName: "City BB", legalForm: "trust", registrationNumber: `TR-${5000 + licSeq}`, registrationAuthority: "Registrar of Trusts, Lahore", ...(over.organization || {}) },
      branch: {
        name: "Main branch", phone: `042 111 ${String(100000 + licSeq).slice(-6)}`, province: "Punjab", city: "Lahore", fullAddress: `${licSeq} Harness Road`,
        location: { latitude: 30.1 + licSeq * 0.01, longitude: 73.2 }, open24h: false, openMinutes: 540, closeMinutes: 1260,
        operatingDays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], ...(over.branch || {}),
      },
      representative: { fullName: "Ayesha Khan", designation: "Managing Trustee", cnic: "35202-1234567-1", isOwner: true, ...(over.representative || {}) },
      // The blood bank form asks for more.
      ...((over.type || "bloodbank") === "bloodbank" ? { services: { components: ["whole_blood", "red_cells"], ...(over.services || {}) }, ...(over.doctor ? { doctor: over.doctor } : {}) } : {}),
      licence: { number: `PBTA/LHR/${5000 + licSeq}`, issueDate: h.day(-100), expiryDate: h.day(265), ...(over.licence || {}) },
    };
  };

  h.readyApp = async (user, over = {}) => {
    const r0 = await h.call(user, "POST", "/organizations/applications", { type: over.type || "bloodbank" });
    assert.equal(r0.status, 201, JSON.stringify(r0.body));
    const id = r0.body.application.id;
    let app;
    for (const [section, data] of Object.entries(h.sections(over))) {
      const r = await h.call(user, "PUT", `/organizations/applications/${id}/sections/${section}`, { data });
      assert.equal(r.status, 200, `${section}: ${JSON.stringify(r.body)}`);
      app = r.body.application;
    }
    for (const kind of ["licence", "legal_registration", "cnic_front", "cnic_back"]) {
      const img = kind.startsWith("cnic");
      const r = await h.call(user, "PUT", `/organizations/applications/${id}/documents/${kind}`, h.fileForm(img ? h.PNG : h.PDF, img ? "image/png" : "application/pdf"));
      assert.equal(r.status, 200, `${kind}: ${JSON.stringify(r.body)}`);
      app = r.body.application;
    }
    return app;
  };

  h.submittedApp = async (over = {}, user = null) => {
    const u = user || (await h.makeUser());
    const app = await h.readyApp(u, over);
    const fresh = (await h.call(u, "GET", `/organizations/applications/${app.id}`)).body.application;
    const r = await h.call(u, "POST", `/organizations/applications/${app.id}/submit`, { declarationAccepted: true, revision: fresh.revision });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return { user: u, app: r.body.application };
  };

  const A = (id, rest = "") => `/admin/organization-applications/${id}${rest}`;
  h.A = A;

  h.claimed = async (admin, over, user) => {
    const s = await h.submittedApp(over, user);
    const r = await h.call(admin, "POST", A(s.app.id, "/claim"), {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return { ...s, view: r.body.application };
  };

  /** What the second admin confirms for a new blood bank. Ignored for the others. */
  h.CONFIRMED = { confirmations: { licence: true, video: true, location: true } };

  h.passAllChecks = async (admin, id) => {
    const stored = await h.M.Application.findById(id).select("type").lean();
    const forBloodBank = stored && stored.type === "bloodbank" ? ["responsible_doctor", "location"] : [];
    for (const key of ["licence_details", "licence_document", "legal_registration", "representative_identity", ...forBloodBank]) {
      const r = await h.call(admin, "PUT", A(id, `/checks/${key}`), { result: "passed" });
      assert.equal(r.status, 200, `${key}: ${JSON.stringify(r.body)}`);
    }
    const method = stored && stored.type === "ambulance" ? "pes_phone" : stored && stored.type === "hospital" ? "phc_portal" : "pbta_website";
    const r = await h.call(admin, "PUT", A(id, "/checks/licence_pbta"), { result: "passed", method, reference: "Authority register" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };

  h.passVideo = async (admin, id) => {
    const soon = new Date(Date.now() + 60 * 1000).toISOString();
    let r = await h.call(admin, "POST", A(id, "/video"), { scheduledAt: soon, method: "google_meet", link: "https://meet.google.com/abc-defg-hij" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await h.call(admin, "POST", A(id, "/video/outcome"), {
      outcome: "passed",
      notes: "All good",
      confirmations: { originalCnic: true, originalLicence: true, identityMatched: true, atBranch: true },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };

  /** A fully approved blood bank. With two-person approval, a second admin confirms. */
  /** A request to the blood bank `s` (from approvedOrg), stored as if `user` had sent it. */
  h.bloodRequest = (s, user, over = {}) =>
    h.M.BloodRequest.create({
      number: `BB-${Math.random().toString(36).slice(2, 8).toUpperCase()}`, userId: user._id, organizationId: s.org._id, branchId: s.branch._id, bankName: "Bank", branchName: s.branch.name,
      bloodGroup: "O+", component: "red_cells", units: 2, urgency: "urgent", consentAt: new Date(), status: "sent", open: true, priority: 0, limits: {},
      history: [{ type: "sent", status: "sent", at: new Date(), by: "requester" }], ...over,
    });

  h.approvedOrg = async (admin, over = {}, user = null) => {
    const { app, user: u } = await h.claimed(admin, over, user);
    await h.passAllChecks(admin, app.id);
    await h.passVideo(admin, app.id);
    let r = await h.call(admin, "POST", A(app.id, "/approve"), {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    if (r.body.application.status !== "approved") {
      r = await h.call(await h.makeAdmin(), "POST", A(app.id, "/approve/confirm"), h.CONFIRMED);
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const stored = await h.M.Application.findById(app.id).lean();
    const org = await h.M.Organization.findById(stored.organizationId).lean();
    const branch = await h.M.Branch.findById(stored.branchId).lean();
    const listing = await (org.type === "ambulance" ? h.M.Ambulance : org.type === "hospital" ? h.M.Hospital : h.M.BloodBank).findOne({ branchId: stored.branchId }).lean();
    return { app, user: u, org, branch, listing, orgId: String(org._id) };
  };

  h.publicBankIds = async () => {
    require("../../utils/ttlCache").clear();
    const r = await h.call(null, "GET", "/forms/bloodbanks?limit=100");
    return (r.body.data || r.body.items || []).map((b) => String(b._id || b.id));
  };

  h.skip = (t) => {
    if (h.skipReason) {
      t.skip(h.skipReason);
      return true;
    }
    return false;
  };

  return h;
};
