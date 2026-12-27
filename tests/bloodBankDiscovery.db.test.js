// F7 Find Blood Banks on a real MongoDB: only verified branches are public, the public
// view hides who owns a listing, blood group, component and open now filters, nearest first, and one
// blood bank with its organization's other branches.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "bbdiscovery" });

const list = async (qs) => {
  require("../utils/ttlCache").clear();
  return (await h.call(null, "GET", `/forms/bloodbanks?${qs}`)).body;
};

const only = (r, banks) => r.data.map((x) => String(x._id)).filter((id) => banks.some((x) => String(x.listing._id) === id));
const setListing = (x, $set) => h.M.BloodBank.updateOne({ _id: x.listing._id }, { $set });

test("search by blood group and component, nearest first, without private fields", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const [a, b, old, none] = [await h.approvedOrg(admin), await h.approvedOrg(admin), await h.approvedOrg(admin), await h.approvedOrg(admin)];
  const all = [a, b, old, none];
  const now = new Date();
  const line = (component, level) => ({ component, bloodGroup: "B-", level });
  await setListing(a, { levels: [line("red_cells", "low")], stockUpdatedAt: now, location: { latitude: 31.5, longitude: 74.3 } });
  await setListing(b, { levels: [line("whole_blood", "low"), line("platelets", "high")], stockUpdatedAt: now, location: { latitude: 31.6, longitude: 74.4 } });
  await setListing(old, { levels: [line("red_cells", "high")], stockUpdatedAt: new Date(now - 25 * 3600e3), location: { latitude: 32.5, longitude: 74.3 } });
  await setListing(none, { levels: [], stockUpdatedAt: now });
  const near = "limit=30&bloodGroup=B-&lat=31.5&lng=74.3&sort=nearest";
  const ids = (...xs) => xs.map((x) => String(x.listing._id));

  let r = await list(near);
  assert.deepEqual(only(r, all), ids(a, b, old), "a bank that has none right now is left out, one with old numbers is not");
  assert.equal(r.data[0].distanceKm, 0);
  const seen = (x) => r.data.find((l) => String(l._id) === String(x.listing._id));
  assert.deepEqual([seen(a), seen(b), seen(old)].map((l) => l.availability), ["low", "low", "ask"]);
  for (const x of r.data) for (const k of ["user", "suspendReason", "isSuspended", "stockRevision"]) assert.equal(x[k], undefined, k);

  // One component: only banks that work with it.
  const Profile = require("../models/bloodBankProfileModel");
  await Profile.updateMany({ _id: { $in: [a, b].map((x) => x.branch._id) } }, { $set: { components: ["red_cells", "whole_blood", "platelets"] } });
  await Profile.updateOne({ _id: old.branch._id }, { $set: { components: ["red_cells"] } });
  r = await list(`${near}&component=platelets`);
  assert.deepEqual(only(r, all), ids(b));
  assert.equal(seen(b).availability, "high");
  r = await list(`${near}&component=red_cells`);
  assert.deepEqual(only(r, all), ids(a, old));

  // Without a blood group every bank is listed, a page at a time.
  r = await list("limit=30");
  assert.equal(only(r, all).length, 4);
  assert.equal(r.data[0].availability, undefined);
  r = await list("limit=1");
  assert.equal(r.hasMore, true);
  // Values that aren't on the lists don't reach the database.
  r = await h.call(null, "GET", "/forms/bloodbanks?limit=30&bloodGroup[$ne]=x&component[$ne]=x&openNow[$ne]=1");
  assert.equal(r.status, 200);
  assert.equal(only(r.body, all).length, 4);

  // Suspended organizations drop out of search and their page.
  await setListing(a, { isSuspended: true });
  assert.ok(!only(await list(near), all).includes(String(a.listing._id)));
  r = await h.call(null, "GET", `/forms/bloodbanks/${a.listing._id}`);
  assert.equal(r.status, 404);
  r = await h.call(null, "GET", "/forms/bloodbanks/not-an-id");
  assert.equal(r.status, 404);
});

test("open now: the filter and the label agree, also past midnight and on closed days", async (t) => {
  if (h.skip(t)) return;
  const finder = require("../services/bloodBank/finder");
  const x = await h.approvedOrg(await h.makeAdmin());
  const at = (iso) => Date.parse(`${iso}+05:00`); // Pakistan time; 28 December 2026 is a Monday
  const day = { open24h: false, openMinutes: 540, closeMinutes: 1020, operatingDays: ["Mon"] };
  const night = { open24h: false, openMinutes: 1200, closeMinutes: 360, operatingDays: ["Mon"] };
  const always = { open24h: true, openMinutes: null, closeMinutes: null, operatingDays: ["Mon"] };
  const cases = [
    [day, "2026-12-28T09:00", true], [day, "2026-12-28T17:00", false], [day, "2026-12-28T08:59", false], [day, "2026-12-29T10:00", false],
    [night, "2026-12-28T19:00", false], [night, "2026-12-28T20:00", true], [night, "2026-12-29T05:59", true], [night, "2026-12-29T06:00", false], [night, "2026-12-28T05:00", false],
    [always, "2026-12-28T00:00", true], [always, "2026-12-27T23:59", false],
    [{ ...day, operatingDays: [] }, "2026-12-29T10:00", true],
    [{ ...day, openMinutes: null, closeMinutes: null }, "2026-12-28T10:00", null],
  ];
  for (const [hours, when, open] of cases) {
    await setListing(x, hours);
    assert.equal(finder.isOpen(hours, at(when)), open, `${JSON.stringify(hours)} at ${when}`);
    assert.equal(!!(await h.M.BloodBank.exists({ _id: x.listing._id, ...finder.openFilter(at(when)) })), !!open, `filter: ${JSON.stringify(hours)} at ${when}`);
  }
  await setListing(x, { ...always, operatingDays: [] });
  assert.equal(only(await list("limit=30&openNow=1"), [x]).length, 1);
  await setListing(x, { open24h: false });
  assert.equal(only(await list("limit=30&openNow=1"), [x]).length, 0);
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
  assert.deepEqual(others, [String(other._id)], "no bank of another organization");
  assert.equal(String(org._id), String(r.body.data.organizationId));
  assert.deepEqual(Object.keys(r.body.data.services).sort(), ["components", "email", "facilities", "hospitalBased", "parentHospital", "secondPhone", "website"]);
  assert.ok(r.body.data.services.components.length > 0);
  assert.ok(!JSON.stringify(r.body).includes("pmdc"), "the doctor stays with the reviewers");
});
