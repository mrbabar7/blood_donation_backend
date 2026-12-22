// HTTP layer for the Other Services workspace of verified organizations (F2 onwards):
// the organizations a person belongs to, licence renewals and ownership transfers.
// Authorization is checked in the services (services/organizations/members.js).
const requests = require("../services/organizations/requests");
const members = require("../services/organizations/members");
const { withUrl } = require("../services/organizations/documentAccess");
const { sendError } = require("./organizationController");

const handle = (fn, status = 200) => async (req, res) => {
  try {
    res.status(status).json({ success: true, ...(await fn(req)) });
  } catch (err) {
    sendError(res, err);
  }
};
const body = (req) => req.body || {};

exports.listMine = handle(async (req) => {
  const list = await members.membershipsOf(req.user._id);
  return {
    organizations: list.map(({ membership, org }) => ({
      id: String(org._id),
      type: org.type,
      name: org.tradingName || org.legalName,
      legalName: org.legalName,
      status: org.status,
      suspension: org.status === "suspended" ? { reason: org.suspension.reason, code: org.suspension.code, at: org.suspension.at } : null,
      role: membership.role,
      branchIds: (membership.branchIds || []).map(String),
      permissions: members.permissionsOf(membership.role),
    })),
  };
});

exports.listRequests = handle(async (req) => ({ requests: await requests.listForOrganization(req.user, req.params.orgId) }));
exports.startRenewal = handle(async (req) => ({ request: await requests.startLicenceRenewal(req.user, req.params.orgId, body(req)) }), 201);
exports.startTransfer = handle(async (req) => ({ request: await requests.startOwnershipTransfer(req.user, req.params.orgId, body(req)) }), 201);
exports.incoming = handle(async (req) => ({ requests: await requests.incomingForUser(req.user) }));
exports.getRequest = handle(async (req) => ({ request: await requests.getForUser(req.user, req.params.id) }));
exports.updateRequest = handle(async (req) => ({ request: await requests.updateLicenceRenewal(req.user, req.params.id, body(req)) }));
exports.uploadFile = handle(async (req) => ({ request: await requests.uploadFile(req.user, req.params.id, req.params.kind, req.file) }));
exports.fileLink = handle(async (req) => ({ link: withUrl(await requests.fileLinkForUser(req.user, req.params.id, req.params.fileId), req) }));
exports.submit = handle(async (req) => ({ request: await requests.submitLicenceRenewal(req.user, req.params.id, body(req)) }));
exports.cancel = handle(async (req) => ({ request: await requests.cancel(req.user, req.params.id) }));
exports.accept = handle(async (req) => ({ request: await requests.acceptOwnershipTransfer(req.user, req.params.id, body(req)) }));
exports.decline = handle(async (req) => ({ request: await requests.declineOwnershipTransfer(req.user, req.params.id) }));
