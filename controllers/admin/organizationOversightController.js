// HTTP layer for platform oversight of verified organizations (F9). Read-only, except for
// pausing a branch. The rules live in services/organizations/oversight.js and branchPause.js.
const svc = require("../../services/organizations/oversight");
const { sendError } = require("../organizationController");

const handle = (fn) => async (req, res) => {
  try {
    res.status(200).json({ success: true, ...(await fn(req)) });
  } catch (err) {
    sendError(res, err);
  }
};
const q = (req) => req.query || {};

// Someone who only monitors sees no phone number or email of the staff.
const { PERMISSIONS, roleHasPermission } = require("../../config/adminPermissions");
const blank = (x) => {
  if (Array.isArray(x)) return x.map(blank);
  if (!x || typeof x !== "object" || x instanceof Date || typeof x.toHexString === "function") return x;
  return Object.fromEntries(Object.entries(x).map(([k, value]) => [k, ["phone", "email"].includes(k) ? "" : blank(value)]));
};
const seenBy = (admin, page) =>
  roleHasPermission(admin.role, PERMISSIONS.APPROVE_VERIFICATION) ? page : { ...page, team: blank(page.team), activity: blank(page.activity) };

exports.list = handle(async (req) => svc.list({ status: q(req).status, q: q(req).q, flag: q(req).flag, page: q(req).page }));
exports.detail = handle(async (req) => seenBy(req.admin, await svc.detail(req.admin, req.params.orgId)));
const pause = require("../../services/organizations/branchPause");
exports.pauseBranch = handle((req) => pause.pauseByPlatform(req.admin, req.params.orgId, req.params.branchId, req.body || {}));
exports.resumeBranch = handle((req) => pause.resumeByPlatform(req.admin, req.params.orgId, req.params.branchId));
exports.licences = handle(async (req) => svc.licences({ state: q(req).state, page: q(req).page }));
exports.stockHealth = handle(async (req) => svc.stockHealth({ issue: q(req).issue, page: q(req).page }));
exports.activity = handle(async (req) => {
  const page = await svc.bankActivity({ before: q(req).before, orgId: q(req).orgId });
  return { ...page, items: seenBy(req.admin, { activity: page.items }).activity };
});
exports.bloodRequests = handle(async (req) => svc.bloodRequests({ status: q(req).status, orgId: q(req).orgId, before: q(req).before, limit: q(req).limit }));
exports.report = handle(async (req) => ({ report: await svc.report({ from: q(req).from, to: q(req).to }) }));
exports.reportCsv = async (req, res) => {
  try {
    const r = await svc.report({ from: q(req).from, to: q(req).to });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="blood-banks-${r.period.from}-to-${r.period.to}.csv"`);
    res.status(200).send(svc.reportCsv(r));
  } catch (err) {
    sendError(res, err);
  }
};

// Ambulance services.
const hosp = require("../../services/organizations/hospitalOversight");
exports.hospitalList = handle(async (req) => hosp.list({ status: q(req).status, q: q(req).q, flag: q(req).flag, page: q(req).page }));
exports.hospitalDetail = handle(async (req) => seenBy(req.admin, await hosp.detail(req.admin, req.params.orgId)));
exports.hospitalRequests = handle(async (req) => hosp.requests({ status: q(req).status, orgId: q(req).orgId, before: q(req).before, limit: q(req).limit }));
const amb = require("../../services/organizations/ambulanceOversight");
exports.ambulanceList = handle(async (req) => amb.list({ status: q(req).status, q: q(req).q, flag: q(req).flag, page: q(req).page }));
exports.ambulanceDetail = handle(async (req) => seenBy(req.admin, await amb.detail(req.admin, req.params.orgId)));
exports.ambulanceTrips = handle(async (req) => amb.trips({ status: q(req).status, orgId: q(req).orgId, before: q(req).before, limit: q(req).limit }));
exports.vehiclesToCheck = handle(async (req) => amb.vehiclesToCheck({ status: q(req).status }));
exports.verifyVehicle = handle(async (req) => amb.verifyVehicle(req.admin, req.params.vehicleId, req.body || {}));
