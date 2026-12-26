// HTTP layer for licence renewals and ownership transfers, admin side (F2). Every rule
// lives in services/organizations/requests.js.
const svc = require("../../services/organizations/requests");
const { withUrl } = require("../../services/organizations/documentAccess");
const { sendError } = require("../organizationController");

const handle = (fn) => async (req, res) => {
  try {
    res.status(200).json({ success: true, ...(await fn(req)) });
  } catch (err) {
    sendError(res, err);
  }
};
const body = (req) => req.body || {};

exports.list = handle(async (req) => svc.adminList({ tab: req.query.tab, type: req.query.type, page: req.query.page, limit: req.query.limit }));
exports.get = handle(async (req) => ({ request: await svc.adminGet(req.params.id) }));
exports.fileLink = handle(async (req) => ({ link: withUrl(await svc.adminFileLink(req.admin, req.params.id, req.params.fileId), req) }));
exports.approve = handle(async (req) => ({ request: await svc.adminApprove(req.admin, req.params.id, body(req)) }));
exports.reject = handle(async (req) => ({ request: await svc.adminReject(req.admin, req.params.id, body(req)) }));
exports.sendBack = handle(async (req) => ({ request: await svc.adminSendBack(req.admin, req.params.id, body(req)) }));
exports.cancelApproval = handle(async (req) => ({ request: await svc.adminCancelApproval(req.admin, req.params.id) }));
exports.startOwnershipTransfer = handle(async (req) => ({ request: await svc.adminStartOwnershipTransfer(req.admin, req.params.orgId, body(req)) }));
