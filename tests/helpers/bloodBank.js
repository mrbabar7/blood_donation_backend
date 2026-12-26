// Shared set-up for the new Blood Bank tests: the switch on, a second branch, staff, and
// a full check that stock, holds and history agree.
const assert = require("node:assert/strict");

module.exports = (h) => {
  process.env.NEW_BLOOD_BANK = "on";
  // holdsOnly: the test holds bags directly, without a request behind the hold.
  const b = { holdsOnly: false };
  let n = 0;
  b.key = () => `test-key-${(n += 1)}-${Math.random().toString(36).slice(2, 10)}`;
  b.url = (orgId, rest = "") => `/organizations/workspace/${orgId}/blood-stock${rest}`;
  b.post = (who, orgId, rest, body, key = b.key()) => h.call(who, "POST", b.url(orgId, rest), body, key ? { "idempotency-key": key } : {});
  b.get = (who, orgId, rest = "") => h.call(who, "GET", b.url(orgId, rest));
  b.bags = (branchId, over = {}) => ({ branchId: String(branchId), bloodGroup: "O+", component: "red_cells", units: 5, collectedOn: h.day(-2), expiresOn: h.day(30), ...over });
  b.models = () => ({
    Batch: require("../../models/bloodBatchModel"), Unit: require("../../models/bloodUnitModel"), Hold: require("../../models/bloodHoldModel"),
    Ledger: require("../../models/bloodLedgerModel"), Operation: require("../../models/bloodStockOperationModel"), Key: require("../../models/bloodActionKeyModel"), Check: require("../../models/bloodStockCheckModel"),
  });

  /** Adds a batch through the API and, unless told not to, clears it. Returns its id. */
  b.stock = async (user, orgId, branchId, over = {}, { cleared = true } = {}) => {
    const body = b.bags(branchId, over);
    let r = await b.post(user, orgId, "/batches", body);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const id = r.body.batch.id;
    if (cleared) {
      r = await b.post(user, orgId, `/batches/${id}/clear`, { units: body.units });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    return id;
  };

  b.secondBranch = async (org, first, over = {}) => {
    const { _id, createdAt, updatedAt, __v, ...copy } = first;
    n += 1;
    return (await h.M.Branch.create({ ...copy, isMain: false, name: `Branch ${n}`, licence: { ...copy.licence, number: `X/${n}`, key: `x${n}${Math.random()}` }, ...over })).toObject();
  };

  b.member = async (orgId, role, branchIds = []) => {
    const u = await h.makeUser();
    await h.M.Membership.create({ organizationId: orgId, userId: u._id, role, branchIds, status: "active" });
    return u;
  };

  b.states = async (filter) => {
    const out = {};
    for (const u of await b.models().Unit.find(filter).lean()) out[u.state] = (out[u.state] || 0) + 1;
    return out;
  };

  /** Fails unless the stock, holds and history of the branch agree completely. */
  b.agrees = async (branchId, options) => {
    const r = await require("../../services/bloodBank/reconcile").checkBranch(branchId, options);
    assert.deepEqual(b.holdsOnly ? r.problems.filter((p) => p.kind !== "hold_without_request") : r.problems, []);
    return r;
  };
  return b;
};
