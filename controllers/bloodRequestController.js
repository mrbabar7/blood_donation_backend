// HTTP layer of the Blood Bank requests and time settings. Rules and permissions live in
// services/bloodBank.
const requests = require("../services/bloodBank/requests");
const settings = require("../services/bloodBank/settings");
const { sendError } = require("./organizationController");

const handle = (fn, status = 200) => async (req, res) => {
  try {
    const { replayed, ...out } = await fn(req);
    if (replayed) res.set("Idempotent-Replay", "true");
    res.status(status).json({ success: true, ...out });
  } catch (err) {
    sendError(res, err);
  }
};
const key = (req) => ({ key: req.get("idempotency-key") });

// The person who asks.
const own = (name) => handle((req) => requests[name](req.user, req.params.id, req.body || {}, key(req)));
exports.create = handle((req) => requests.create(req.user, req.body || {}, key(req)), 201);
exports.mine = handle((req) => requests.mine(req.user, { show: req.query.show, page: req.query.page }));
exports.getMine = handle((req) => requests.getMine(req.user, req.params.id));
exports.cancel = own("cancel");
exports.answer = own("answer");
exports.editContact = own("editContact");

// Staff.
const staff = (name) => handle((req) => requests[name](req.user, req.params.orgId, req.params.id, req.body || {}, key(req)));
exports.list = handle((req) => requests.list(req.user, req.params.orgId, { branchId: req.query.branchId || null, tab: req.query.tab, page: req.query.page }));
exports.get = handle((req) => requests.get(req.user, req.params.orgId, req.params.id));
exports.bagsFor = handle((req) => requests.bagsFor(req.user, req.params.orgId, req.params.id, { component: req.query.component, minutes: req.query.minutes }));
for (const name of ["open", "ask", "hold", "markReady", "change", "extend", "handover", "decline"]) exports[name] = staff(name);

const branchOf = (req) => ({ branchId: req.query.branchId || null });
exports.report = handle(async (req) => ({ report: await require("../services/bloodBank/report").forBank(req.user, req.params.orgId, { ...branchOf(req), days: req.query.days }) }));

// Time limits.
exports.settings = handle((req) => settings.get(req.user, req.params.orgId, branchOf(req)));
exports.updateSettings = handle((req) => settings.update(req.user, req.params.orgId, req.body || {}, branchOf(req)));
exports.platformSettings = handle(() => settings.platform());
exports.updatePlatformSettings = handle((req) => settings.updatePlatform(req.admin, req.body || {}));
