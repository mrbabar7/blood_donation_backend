// Admin Requests page: the "Expired" tab lists requests whose status is expired
// (Phase 0 review). It used to filter on the legacy TTL date `expireAt`, which no
// request carries any more, so the tab was always empty.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const Module = require("module");

const seen = [];
const chain = (rows) => {
  const q = { populate: () => q, sort: () => q, skip: () => q, limit: () => q, lean: async () => rows };
  return q;
};
const stubs = {
  [path.resolve(__dirname, "../models/formModel.js")]: {
    DonationRequest: {
      find: (filter) => (seen.push(filter), chain([{ _id: "r1", status: filter.status || "x" }])),
      countDocuments: async () => 1,
    },
  },
  [path.resolve(__dirname, "../controllers/notificationController.js")]: { createNotification: async () => {} },
  [path.resolve(__dirname, "../controllers/admin/auditLogController.js")]: { writeAuditLog: async () => {} },
};
const origLoad = Module._load;
Module._load = function (request, parent, ...rest) {
  if (parent && request.startsWith(".")) {
    const resolved = path.resolve(path.dirname(parent.filename), request);
    const hit = stubs[resolved] || stubs[resolved + ".js"];
    if (hit) return hit;
  }
  return origLoad.call(this, request, parent, ...rest);
};
const { listRequests } = require("../controllers/admin/requestsController");
Module._load = origLoad;

const run = async (status) => {
  seen.length = 0;
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await listRequests({ query: { status } }, res);
  return { filter: seen[0], res };
};

test("Expired tab filters by status 'expired', not by the TTL date", async () => {
  const { filter, res } = await run("expired");
  assert.deepEqual(filter, { status: "expired" });
  assert.equal(res.code, 200);
  assert.equal(res.body.requests.length, 1);
  assert.equal(res.body.requests[0].status, "expired");
});

test("the other tabs are unchanged", async () => {
  assert.deepEqual((await run("live")).filter, { status: { $in: ["pending", "accepted"] } });
  const today = (await run("fulfilled_today")).filter;
  assert.equal(today.status, "completed");
  assert.ok(today.completedAt.$gte instanceof Date);
  assert.deepEqual((await run(undefined)).filter, {});
});
