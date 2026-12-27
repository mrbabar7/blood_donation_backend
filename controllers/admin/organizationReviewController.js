// HTTP layer for the admin review of organization applications (feature F2). The router
// requires the "Approve verification" permission; every rule lives in
// services/organizations/review.js.
const review = require("../../services/organizations/review");
const { publicReviewConfig } = require("../../services/organizations/reviewConfig");
const { sendError } = require("../organizationController");

const handle = (fn) => async (req, res) => {
  try {
    res.status(200).json({ success: true, ...(await fn(req)) });
  } catch (err) {
    sendError(res, err);
  }
};

const body = (req) => req.body || {};

exports.config = (req, res) => res.status(200).json({ success: true, config: publicReviewConfig() });
exports.list = handle(async (req) => ({
  ...(await review.listQueue({ tab: req.query.tab, q: req.query.q, city: req.query.city, type: req.query.type, page: req.query.page, limit: req.query.limit })),
  counts: await review.queueCounts({ type: req.query.type }),
}));
exports.get = handle(async (req) => ({ application: await review.getForAdmin(req.params.id) }));
exports.documentLink = handle(async (req) => ({
  link: require("../../services/organizations/documentAccess").withUrl(await review.documentLinkForAdmin(req.admin, req.params.id, req.params.documentId), req),
}));
exports.claim = handle(async (req) => ({ application: await review.claim(req.admin, req.params.id, body(req)) }));
exports.release = handle(async (req) => ({ application: await review.release(req.admin, req.params.id, body(req)) }));
exports.setCheck = handle(async (req) => ({ application: await review.setCheck(req.admin, req.params.id, req.params.check, body(req)) }));
exports.scheduleVideo = handle(async (req) => ({ application: await review.scheduleVideo(req.admin, req.params.id, body(req)) }));
exports.recordVideo = handle(async (req) => ({ application: await review.recordVideo(req.admin, req.params.id, body(req)) }));
exports.requestCorrections = handle(async (req) => ({ application: await review.requestCorrections(req.admin, req.params.id, body(req)) }));
exports.approve = handle(async (req) => ({ application: await review.approve(req.admin, req.params.id, body(req)) }));
exports.confirmApproval = handle(async (req) => ({ application: await review.confirmApproval(req.admin, req.params.id, body(req)) }));
exports.cancelApproval = handle(async (req) => ({ application: await review.cancelApproval(req.admin, req.params.id, body(req)) }));
exports.reject = handle(async (req) => ({ application: await review.reject(req.admin, req.params.id, body(req)) }));
exports.sendBack = handle(async (req) => ({ application: await review.sendBack(req.admin, req.params.id, body(req)) }));

// Suspending is a permission of its own. Without the review permission the answer leaves out
// the application: identity numbers, contact details and documents.
const { PERMISSIONS, roleHasPermission } = require("../../config/adminPermissions");
const seenBy = (admin, a) => (roleHasPermission(admin.role, PERMISSIONS.APPROVE_VERIFICATION) ? a : { id: a.id, type: a.type, status: a.status, organizationRecord: a.organizationRecord });
exports.suspend = handle(async (req) => ({ application: seenBy(req.admin, await review.suspend(req.admin, req.params.id, body(req))) }));
exports.reinstate = handle(async (req) => ({ application: seenBy(req.admin, await review.reinstate(req.admin, req.params.id, body(req))) }));
