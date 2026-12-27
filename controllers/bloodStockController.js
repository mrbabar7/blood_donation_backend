// HTTP layer of the Blood Bank stock. Rules and permissions live in services/bloodBank.
const stock = require("../services/bloodBank/stock");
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
const change = (name, status) =>
  handle((req) => stock[name](req.user, req.params.orgId, req.params.batchId, req.body || {}, { key: req.get("idempotency-key") }), status);

exports.overview = handle((req) => stock.overview(req.user, req.params.orgId, { branchId: req.query.branchId || null }));
exports.batches = handle((req) => {
  const { branchId, bloodGroup, component, show, q, page } = req.query;
  return stock.batches(req.user, req.params.orgId, { branchId, bloodGroup, component, show, q, page });
});
exports.batch = handle((req) => stock.batch(req.user, req.params.orgId, req.params.batchId));
exports.unitHistory = handle((req) => stock.unitHistory(req.user, req.params.orgId, req.params.unitId));
exports.history = handle((req) => stock.history(req.user, req.params.orgId, { branchId: req.query.branchId, before: req.query.before, limit: req.query.limit }));

exports.receive = handle((req) => stock.receive(req.user, req.params.orgId, req.body || {}, { key: req.get("idempotency-key") }), 201);
exports.clear = change("clear");
exports.backToTesting = change("backToTesting");
exports.discard = change("discard");
exports.transfer = change("transfer");
