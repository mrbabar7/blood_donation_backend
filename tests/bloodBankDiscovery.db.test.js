// F7 Find Blood Banks on a real MongoDB: only verified branches are public, the public
// view hides who owns a listing, blood group and level filters, nearest first, and one
// blood bank with its organization's other branches.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bbdiscovery" });

const list = async (qs) => {
  require("../utils/ttlCache").clear();
  return (await h.call(null, "GET", `/forms/bloodbanks?${qs}`)).body;
};

test("search by blood group and level, nearest first, without private fields", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const a = await h.approvedOrg(admin);
  const b = await h.approvedOrg(admin);
  await h.M.BloodBank.updateOne({ _id: a.listing._id }, { $set: { stock: [{ bloodGroup: "B-", level: "low" }], location: { latitude: 31.5, longitude: 74.3 } } });
  await h.M.BloodBank.updateOne({ _id: b.listing._id }, { $set: { stock: [{ bloodGroup: "B-", level: "high" }], location: { latitude: 31.6, longitude: 74.4 } } });

  let r = await list("limit=30&bloodGroup=B-");
  const ids = r.data.map((x) => String(x._id));
  assert.ok(ids.includes(String(a.listing._id)) && ids.includes(String(b.listing._id)));
  for (const x of r.data) {
    assert.equal(x.user, undefined, "owner account stays private");
    assert.equal(x.suspendReason, undefined);
    assert.equal(x.isSuspended, undefined);
  }
  r = await list("limit=30&bloodGroup=B-&minLevel=medium");
  assert.deepEqual(r.data.map((x) => String(x._id)).filter((id) => [String(a.listing._id), String(b.listing._id)].includes(id)), [String(b.listing._id)]);
  r = await list("limit=30&bloodGroup=AB-");
  assert.ok(!r.data.some((x) => [String(a.listing._id), String(b.listing._id)].includes(String(x._id))));
  r = await list("limit=30&bloodGroup=B-&lat=31.5&lng=74.3&sort=nearest");
  assert.equal(String(r.data[0]._id), String(a.listing._id));
  assert.equal(r.data[0].distanceKm, 0);
  // Without a page size the first page comes back; the owner is never shown.
  require("../utils/ttlCache").clear();
  r = (await h.call(null, "GET", "/forms/bloodbanks")).body;
  assert.ok(r.data.length >= 2);
  assert.ok(r.data.every((x) => x.user === undefined));

  // Suspended organizations drop out of search and their page.
  await h.M.BloodBank.updateOne({ _id: a.listing._id }, { $set: { isSuspended: true } });
  r = await list("limit=30&bloodGroup=B-");
  assert.ok(!r.data.some((x) => String(x._id) === String(a.listing._id)));
  r = await h.call(null, "GET", `/forms/bloodbanks/${a.listing._id}`);
  assert.equal(r.status, 404);
  r = await h.call(null, "GET", "/forms/bloodbanks/not-an-id");
  assert.equal(r.status, 404);
});

test("one blood bank shows the organization's other public branches", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { org, listing } = await h.approvedOrg(admin);
  const other = await h.M.BloodBank.create({
    ...(({ _id, createdAt, updatedAt, __v, branchId, ...rest }) => rest)(listing),
    name: `${listing.name} (Johar)`,
    branchId: new (require("mongoose").Types.ObjectId)(),
  });
  const hidden = await h.M.BloodBank.create({
    ...(({ _id, createdAt, updatedAt, __v, branchId, ...rest }) => rest)(listing),
    name: `${listing.name} (Closed)`,
    branchId: new (require("mongoose").Types.ObjectId)(),
    isSuspended: true,
  });
  const r = await h.call(null, "GET", `/forms/bloodbanks/${listing._id}?lat=31.5&lng=74.3`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(String(r.body.data._id), String(listing._id));
  assert.equal(r.body.data.user, undefined);
  const others = r.body.otherBranches.map((x) => String(x._id));
  assert.ok(others.includes(String(other._id)));
  assert.ok(!others.includes(String(hidden._id)));
  assert.equal(String(org._id), String(r.body.data.organizationId));
});
