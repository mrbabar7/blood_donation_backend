// F5 branches on a real MongoDB: adding a branch through review, editing what isn't
// verified, closing a branch, per-branch licences and listings, and who may do what.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "orgbranches" });

const W = (orgId, rest = "") => `/organizations/workspace/${orgId}${rest}`;
const R = (id, rest = "") => `/organizations/requests/${id}${rest}`;
const AR = (id, rest = "") => `/admin/organization-requests/${id}${rest}`;
let seq = 0;
function newBranch(over = {}) {
  seq += 1;
  return {
    branch: {
      name: `Gulberg ${seq}`, phone: `042 222 ${String(300000 + seq)}`, province: "Punjab", city: "Lahore", fullAddress: `${seq} Main Boulevard, Gulberg`,
      location: { latitude: 31.5 + seq * 0.01, longitude: 74.35 }, open24h: true, operatingDays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], ...(over.branch || {}),
    },
    licence: { number: `PBTA/LHR/B${7000 + seq}`, issueDate: h.day(-30), expiryDate: h.day(300), ...(over.licence || {}) },
    services: { components: ["red_cells"] },
  };
}
async function submitted(user, orgId, over) {
  let r = await h.call(user, "POST", W(orgId, "/requests/new-branch"), newBranch(over));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.request.id;
  r = await h.call(user, "PUT", R(id, "/files/licence"), h.fileForm(h.PDF, "application/pdf"));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(user, "POST", R(id, "/submit"), { revision: r.body.request.revision });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.request;
}
const approveBody = { method: "pbta_website", documentMatches: true, locationVerified: true, video: { at: new Date().toISOString(), method: "google_meet", atBranch: true, originalLicence: true } };

test("a new branch goes live only after review, with its own listing", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, org } = await h.approvedOrg(admin);

  // Incomplete drafts can't be sent; errors name the fields.
  let r = await h.call(user, "POST", W(orgId, "/requests/new-branch"), { branch: { name: "X" } });
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.name);
  r = await h.call(user, "POST", W(orgId, "/requests/new-branch"), { branch: { name: "Johar Town" } });
  assert.equal(r.status, 201);
  const draft = r.body.request;
  r = await h.call(user, "POST", R(draft.id, "/submit"), {});
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.fullAddress && r.body.errors.number);
  r = await h.call(user, "POST", W(orgId, "/requests/new-branch"), newBranch());
  assert.equal(r.body.code, "ALREADY_OPEN", "one branch at a time");
  await h.call(user, "POST", R(draft.id, "/cancel"), {});

  const req = await submitted(user, orgId);
  assert.equal(req.status, "submitted");
  assert.equal(req.data.flags, undefined, "review flags stay with the reviewers");
  const before = await h.publicBankIds();

  // The reviewer must confirm the licence, the document and the location.
  r = await h.call(admin, "POST", AR(req.id, "/approve"), { method: "pbta_website" });
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.documentMatches && r.body.errors.locationVerified);
  r = await h.call(admin, "GET", AR(req.id));
  assert.equal(r.body.request.type, "new_branch");
  assert.ok(Array.isArray(r.body.request.flags));
  r = await h.call(admin, "POST", AR(req.id, "/approve"), approveBody);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.request.status, "approved");

  const branches = await h.M.Branch.find({ organizationId: org._id }).lean();
  assert.equal(branches.length, 2);
  const added = branches.find((b) => !b.isMain);
  assert.equal(added.status, "active");
  const listing = await h.M.BloodBank.findOne({ branchId: added._id }).lean();
  assert.ok(listing, "the branch has its own listing");
  assert.match(listing.name, /\(Gulberg \d+\)/);
  assert.equal(String(listing.user), String(user._id));
  const after = await h.publicBankIds();
  assert.equal(after.length, before.length + 1);

  const list = (await h.call(user, "GET", W(orgId, "/branches"))).body;
  assert.equal(list.branches.length, 2);
  assert.ok(list.branches.every((b) => b.listed));
  const d = (await h.call(user, "GET", W(orgId, "/dashboard"))).body.dashboard;
  assert.equal(d.branches.length, 2);
  assert.ok(d.activity.some((a) => a.type === "new_branch_approved"));
});

test("a licence already registered is refused; reviewers see nearby branches of other organizations", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const a = await h.approvedOrg(admin);
  const b = await h.approvedOrg(admin);
  let r = await h.call(a.user, "POST", W(a.orgId, "/requests/new-branch"), newBranch({ licence: { number: b.branch.licence.number } }));
  const id = r.body.request.id;
  await h.call(a.user, "PUT", R(id, "/files/licence"), h.fileForm(h.PDF, "application/pdf"));
  r = await h.call(a.user, "POST", R(id, "/submit"), {});
  assert.equal(r.body.code, "DUPLICATE_LICENCE");
  await h.call(a.user, "POST", R(id, "/cancel"), {});

  // Right next to the other organization's main branch.
  const near = { latitude: b.branch.location.latitude + 0.0001, longitude: b.branch.location.longitude };
  const req = await submitted(a.user, a.orgId, { branch: { location: near } });
  r = await h.call(admin, "GET", AR(req.id));
  const flag = r.body.request.flags.find((f) => f.code === "NEARBY_BRANCH");
  assert.ok(flag, JSON.stringify(r.body.request.flags));
  assert.equal(flag.related.branchName, b.branch.name);
  r = await h.call(admin, "POST", AR(req.id, "/reject"), { note: "This location is another blood bank's premises." });
  assert.equal(r.body.request.status, "rejected");
  assert.equal(await h.M.Branch.countDocuments({ organizationId: a.org._id }), 1);
});

test("unverified details can be edited; verified ones can't; closing hides the branch and closes its requests", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, org, branch } = await h.approvedOrg(admin);
  const req = await submitted(user, orgId);
  await h.call(admin, "POST", AR(req.id, "/approve"), approveBody);
  const added = await h.M.Branch.findOne({ organizationId: org._id, isMain: false }).lean();

  let r = await h.call(user, "PUT", W(orgId, `/branches/${added._id}`), { fullAddress: "Somewhere else" });
  assert.equal(r.body.code, "VERIFIED_FIELD");
  r = await h.call(user, "PUT", W(orgId, `/branches/${added._id}`), { open24h: false });
  assert.equal(r.status, 400, "hours are needed when not open all day");
  r = await h.call(user, "PUT", W(orgId, `/branches/${added._id}`), { open24h: false, openMinutes: 480, closeMinutes: 1200, phone: "042 999 888 777", updatedAt: added.updatedAt });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(user, "PUT", W(orgId, `/branches/${added._id}`), { phone: "042 999 888 776", updatedAt: added.updatedAt });
  assert.equal(r.body.code, "STALE", "stale edits are refused");
  let listing = await h.M.BloodBank.findOne({ branchId: added._id }).lean();
  assert.equal(listing.openMinutes, 480);
  assert.equal(listing.timing, "08:00 to 20:00");

  // A request waiting at the branch is closed with it.
  const seeker = await h.makeUser();
  const ask = (bloodGroup) => h.call(seeker, "POST", "/blood-requests", { branchId: String(added._id), bloodGroup, component: "red_cells", units: 1, urgency: "urgent", contactPhone: "0300 1234567", consent: true }, { "idempotency-key": `ask-${bloodGroup.replace("+", "")}-${added._id}` });
  r = await ask("O+");
  assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await h.call(user, "POST", W(orgId, `/branches/${branch._id}/close`), { reason: "Moving out" });
  assert.equal(r.body.code, "MAIN_BRANCH");
  r = await h.call(user, "POST", W(orgId, `/branches/${added._id}/close`), { reason: "Lease ended" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.requestsClosed, 1);
  const asked = await h.M.BloodRequest.findOne({ branchId: added._id }).lean();
  assert.deepEqual([asked.status, asked.closedReason], ["not_provided", "bank_unavailable"]);
  listing = await h.M.BloodBank.findOne({ branchId: added._id }).lean();
  assert.equal(listing.isVerified, false);
  assert.ok(!(await h.publicBankIds()).includes(String(listing._id)));
  r = await ask("A+");
  assert.equal(r.body.code, "BANK_NOT_SERVING", JSON.stringify(r.body));
  // The licence of a closed branch still can't be registered by anyone else.
  assert.equal((await h.M.Branch.findById(added._id).lean()).dedupeActive, true);
});

test("branch rules follow roles and branch limits; an expired branch licence hides only that branch", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, org, branch, app } = await h.approvedOrg(admin);
  const req = await submitted(user, orgId);
  await h.call(admin, "POST", AR(req.id, "/approve"), approveBody);
  const added = await h.M.Branch.findOne({ organizationId: org._id, isMain: false }).lean();

  const desk = await h.makeUser();
  await h.M.Membership.create({ organizationId: org._id, userId: desk._id, role: "front_desk", status: "active" });
  assert.equal((await h.call(desk, "PUT", W(orgId, `/branches/${added._id}`), { phone: "042 111 000 111" })).status, 403);
  assert.equal((await h.call(desk, "POST", W(orgId, "/requests/new-branch"), newBranch())).status, 403);
  const bm = await h.makeUser();
  await h.M.Membership.create({ organizationId: org._id, userId: bm._id, role: "manager", status: "active", branchIds: [added._id] });
  assert.equal((await h.call(bm, "PUT", W(orgId, `/branches/${branch._id}`), { phone: "042 111 000 111" })).body.code, "NOT_YOUR_BRANCH");
  assert.equal((await h.call(bm, "PUT", W(orgId, `/branches/${added._id}`), { phone: "042 111 000 112" })).status, 200);
  assert.equal((await h.call(bm, "POST", W(orgId, `/branches/${added._id}/close`), { reason: "Lease ended" })).status, 403);
  assert.equal((await h.call(bm, "POST", W(orgId, "/requests/new-branch"), newBranch())).status, 403);
  const listForBm = (await h.call(bm, "GET", W(orgId, "/branches"))).body;
  assert.deepEqual(listForBm.branches.map((b) => b.id), [String(added._id)]);
  assert.equal(listForBm.canAdd, false);

  // The added branch's licence lapses: only that listing hides; the organization stays verified.
  await h.M.Branch.updateOne({ _id: added._id }, { $set: { "licence.expiryDate": h.day(-1) } });
  await require("../services/organizations/review").runLicenceExpiry();
  const o = await h.M.Organization.findById(org._id).lean();
  assert.equal(o.status, "verified");
  const lAdded = await h.M.BloodBank.findOne({ branchId: added._id }).lean();
  const lMain = await h.M.BloodBank.findOne({ branchId: branch._id }).lean();
  assert.equal(lAdded.isVerified, false);
  assert.equal(lAdded.suspendReason, "Branch licence expired");
  assert.equal(lMain.isVerified, true);
  assert.ok(app);
});
