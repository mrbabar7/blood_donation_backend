// HTTP layer for service conversations (services/chat/conversations.js). Every rule
// is enforced in the service; this only maps requests and errors.
const chat = require("../services/chat/conversations");
const { sendError } = require("./organizationController");

const handle = (fn, status = 200) => async (req, res) => {
  try {
    res.status(status).json({ success: true, ...(await fn(req)) });
  } catch (err) {
    sendError(res, err);
  }
};
const as = (req) => (req.query && (req.query.as === "org" || req.query.as === "user") ? req.query.as : null);
const body = (req) => req.body || {};

exports.inbox = handle(async (req) => chat.inbox(req.user, { before: req.query.before, limit: req.query.limit }));
exports.orgInbox = handle(async (req) =>
  chat.orgInbox(req.user, req.params.orgId, { branchId: req.query.branchId, unread: req.query.unread === "1", before: req.query.before, limit: req.query.limit }),
);
exports.open = handle(async (req) => ({ conversation: await chat.open(req.user, { kind: body(req).kind, refId: body(req).refId, as: body(req).as || as(req) }) }));
exports.get = handle(async (req) => ({ conversation: await chat.get(req.user, req.params.id, { as: as(req) }) }));
exports.messages = handle(async (req) => chat.messages(req.user, req.params.id, { before: req.query.before, limit: req.query.limit, as: as(req) }));
exports.send = handle(async (req) => chat.send(req.user, req.params.id, body(req), req.file || null, { as: as(req) }), 201);
exports.read = handle(async (req) => chat.markRead(req.user, req.params.id, { as: as(req) }));
exports.delivered = handle(async (req) => chat.delivered(req.user, req.params.id, { as: as(req) }));
exports.withdraw = handle(async (req) => chat.withdraw(req.user, req.params.id, req.params.messageId, { as: as(req) }));
exports.report = handle(async (req) => chat.report(req.user, req.params.id, { messageId: body(req).messageId || null, reason: body(req).reason, note: body(req).note }, { as: as(req) }), 201);
exports.blockOrganization = handle(async (req) => chat.blockOrganization(req.user, req.params.orgId));
exports.unblockOrganization = handle(async (req) => chat.unblockOrganization(req.user, req.params.orgId));
exports.blockedOrganizations = handle(async (req) => ({ organizations: await chat.blockedOrganizations(req.user) }));

// Photos stream through the server after the access check; nothing is cached on shared devices.
exports.image = async (req, res) => {
  try {
    const { buffer, mimeType } = await chat.image(req.user, req.params.id, req.params.messageId, { as: as(req) });
    res.set({
      "Content-Type": mimeType,
      "Content-Length": String(buffer.length),
      "Cache-Control": "private, no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.status(200).send(buffer);
  } catch (err) {
    sendError(res, err);
  }
};

// ---- admin ----
exports.adminReports = handle(async (req) => chat.adminReports({ status: req.query.status, page: req.query.page }));
exports.adminReport = handle(async (req) => chat.adminReport(req.admin, req.params.id));
exports.adminResolve = handle(async (req) => chat.resolveReport(req.admin, req.params.id, body(req)));
