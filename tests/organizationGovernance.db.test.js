// F2 hardening on a real MongoDB: two-person approval and conflicts of interest, licence
// renewal, ownership transfer, an owner who leaves or is banned, the applicant's old
// listing, pending reservations at old listings, and private files in requests.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "orggovernance" });

const R = (id, rest = "") => `/organizations/requests/${id}${rest}`;
const AR = (id, rest = "") => `/admin/organization-requests/${id}${rest}`;
// Two-person approval is always on; kept as a wrapper so the tests read the same.
const withTwoPerson = async (fn) => fn();

test("approval needs a second admin; any change withdraws the proposal; nobody reviews their own application", async (t) => {
  if (h.skip(t)) return;
  await withTwoPerson(async () => {
    const admin = await h.makeAdmin();
    const second = await h.makeAdmin();
    const { app } = await h.claimed(admin);
    await h.passAllChecks(admin, app.id);
    await h.passVideo(admin, app.id);
    let r = await h.call(admin, "POST", h.A(app.id, "/approve"), {});
    assert.equal(r.status, 200);
    assert.equal(r.body.application.status, "in_review", "only proposed");
    assert.equal(r.body.application.review.approval.requestedByName, admin.name);
    const queue = await h.call(second, "GET", "/admin/organization-applications?tab=awaiting_approval");
    assert.ok(queue.body.items.some((x) => x.id === app.id));
    r = await h.call(admin, "POST", h.A(app.id, "/approve/confirm"), {});
    assert.equal(r.body.code, "SAME_ADMIN");

    // The reviewer changes something: the proposal is withdrawn and must be made again.
    r = await h.call(admin, "PUT", h.A(app.id, "/checks/licence_document"), { result: "passed", note: "Re-checked" });
    assert.equal(r.body.application.review.approval.requestedBy, null);
    r = await h.call(second, "POST", h.A(app.id, "/approve/confirm"), {});
    assert.equal(r.body.code, "NO_APPROVAL_PENDING");

    await h.call(admin, "POST", h.A(app.id, "/approve"), {});
    r = await h.call(second, "POST", h.A(app.id, "/approve/confirm"), {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.application.status, "approved");
    assert.match(r.body.application.review.decidedByName, new RegExp(`${admin.name} and ${second.name}`));
  });

  // Conflict of interest: staff can't claim an application from their own user account.
  const applicant = await h.makeUser({ email: "staffer@example.test" });
  const { app } = await h.submittedApp({}, applicant);
  const staffer = await h.makeAdmin("medical_reviewer", { email: "staffer@example.test" });
  const r = await h.call(staffer, "POST", h.A(app.id, "/claim"), {});
  assert.equal(r.body.code, "CONFLICT_OF_INTEREST");
});

test("licence renewal: the owner sends a renewed licence; approval updates it and lifts an expiry suspension", async (t) => {
  if (h.skip(t)) return;
  const review = require("../services/organizations/review");
  const admin = await h.makeAdmin();
  const { user, orgId, branch, listing } = await h.approvedOrg(admin, { licence: { expiryDate: h.day(20) } });
  await review.runLicenceExpiry({ now: Date.now() + 25 * 86400e3 });
  assert.equal((await h.M.Organization.findById(orgId)).suspension.code, "licence_expired");
  assert.ok(!(await h.publicBankIds()).includes(String(listing._id)));

  // The workspace shows the organization and what the role may do, even while suspended.
  const ws = await h.call(user, "GET", "/organizations/workspace");
  const mine = ws.body.organizations.find((o) => o.id === orgId);
  assert.equal(mine.role, "owner");
  assert.equal(mine.status, "suspended");
  assert.ok(mine.permissions.includes("licence.renew"));
  assert.equal(mine.mainBranch.licence.number, branch.licence.number);
  assert.equal(mine.mainBranch.licence.expiryDate, branch.licence.expiryDate);

  // Strangers can't see or start anything.
  const stranger = await h.makeUser();
  assert.equal((await h.call(stranger, "POST", `/organizations/workspace/${orgId}/requests/licence-renewal`, {})).status, 404);

  let r = await h.call(user, "POST", `/organizations/workspace/${orgId}/requests/licence-renewal`, { number: branch.licence.number, issueDate: h.day(-1), expiryDate: h.day(10) });
  assert.equal(r.body.code, "INVALID", "must expire after the current licence");
  r = await h.call(user, "POST", `/organizations/workspace/${orgId}/requests/licence-renewal`, { number: `${branch.licence.number}-R`, issueDate: h.day(-1), expiryDate: h.day(730) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.request.id;
  assert.equal((await h.call(user, "POST", `/organizations/workspace/${orgId}/requests/licence-renewal`, {})).body.code, "ALREADY_OPEN");
  r = await h.call(user, "POST", R(id, "/submit"), {});
  assert.equal(r.body.code, "INCOMPLETE", "the copy is required");
  r = await h.call(user, "PUT", R(id, "/files/licence"), h.fileForm(h.PDF, "application/pdf", "renewed.pdf"));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(user, "POST", R(id, "/submit"), {});
  assert.equal(r.body.request.status, "submitted");
  assert.equal((await h.call(user, "PUT", R(id), { number: "X-1" })).body.code, "NOT_EDITABLE");

  const list = await h.call(admin, "GET", "/admin/organization-requests?tab=open");
  assert.ok(list.body.items.some((x) => x.id === id));
  const view = (await h.call(admin, "GET", AR(id))).body.request;
  const link = await h.call(admin, "GET", AR(id, `/files/${view.files[0].id}/link`));
  assert.equal((await fetch(h.base + link.body.link.path)).status, 200);

  r = await h.call(admin, "POST", AR(id, "/approve"), {});
  assert.equal(r.body.code, "INVALID", "needs how it was confirmed");
  r = await h.call(admin, "POST", AR(id, "/approve"), { method: "pbta_website", reference: "PBTA register", documentMatches: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const b = await h.M.Branch.findById(branch._id);
  assert.equal(b.licence.number, `${branch.licence.number}-R`);
  assert.equal(b.licence.expiryDate, h.day(730));
  assert.equal((await h.M.Organization.findById(orgId)).status, "verified", "reinstated after renewal");
  assert.ok((await h.publicBankIds()).includes(String(listing._id)));
  assert.ok(await h.M.Notification.exists({ userId: user._id, message: /renewed licence .* was approved and the blood bank is live again/ }));
});

test("ownership transfer: the new owner accepts with their CNIC and two admins approve", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user: owner, orgId, listing } = await h.approvedOrg(admin);
  const newOwner = await h.makeUser({ email: "new.owner@example.test" });

  let r = await h.call(owner, "POST", `/organizations/workspace/${orgId}/requests/ownership-transfer`, { contact: "nobody@example.test" });
  assert.equal(r.body.code, "USER_NOT_FOUND");
  r = await h.call(owner, "POST", `/organizations/workspace/${orgId}/requests/ownership-transfer`, { contact: "NEW.OWNER@example.test", formerOwnerStays: true, note: "Retiring" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.request.id;
  assert.equal(r.body.request.status, "awaiting_acceptance");

  const incoming = await h.call(newOwner, "GET", "/organizations/requests/incoming");
  assert.equal(incoming.body.requests[0].id, id);
  assert.equal(incoming.body.requests[0].youAreNewOwner, true);
  // The owner can't upload the new owner's identity documents.
  assert.equal((await h.call(owner, "PUT", R(id, "/files/cnic_front"), h.fileForm(h.PNG, "image/png"))).body.code, "NOT_EDITABLE");
  r = await h.call(newOwner, "POST", R(id, "/accept"), { fullName: "Bilal Ahmed", designation: "Director", cnic: "35202-7654321-3", declarationAccepted: true });
  assert.equal(r.body.code, "INCOMPLETE");
  for (const k of ["cnic_front", "cnic_back"]) {
    r = await h.call(newOwner, "PUT", R(id, `/files/${k}`), h.fileForm(h.PNG, "image/png", `${k}.png`));
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  // The current owner sees the request but not the new owner's CNIC images or number.
  const ownerView = (await h.call(owner, "GET", R(id))).body.request;
  assert.equal(ownerView.data.newOwner, undefined);
  const cnicFile = (await h.call(newOwner, "GET", R(id))).body.request.files[0];
  assert.equal((await h.call(owner, "GET", R(id, `/files/${cnicFile.id}/link`))).status, 404);
  r = await h.call(newOwner, "POST", R(id, "/accept"), { fullName: "Bilal Ahmed", designation: "Director", cnic: "35202-7654321-3", declarationAccepted: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.request.status, "submitted");

  await withTwoPerson(async () => {
    const second = await h.makeAdmin();
    r = await h.call(admin, "POST", AR(id, "/approve"), {});
    assert.equal(r.body.code, "INVALID", "identity must be confirmed");
    r = await h.call(admin, "POST", AR(id, "/approve"), { identityVerified: true });
    assert.equal(r.body.request.status, "submitted");
    assert.equal(r.body.request.review.approval.requestedByName, admin.name);
    assert.equal((await h.call(admin, "POST", AR(id, "/approve"), { identityVerified: true })).body.code, "SAME_ADMIN");
    r = await h.call(second, "POST", AR(id, "/approve"), { identityVerified: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.request.status, "approved");
  });

  const ms = await h.M.Membership.find({ organizationId: orgId }).lean();
  assert.equal(ms.find((m) => String(m.userId) === String(newOwner._id)).role, "owner");
  assert.equal(ms.find((m) => String(m.userId) === String(owner._id)).role, "manager", "the former owner stayed on");
  assert.equal(String((await h.M.BloodBank.findById(listing._id)).user), String(newOwner._id));
  const ws = await h.call(newOwner, "GET", "/organizations/workspace");
  assert.equal(ws.body.organizations[0].role, "owner");
  // A manager can't start another transfer.
  assert.equal((await h.call(owner, "POST", `/organizations/workspace/${orgId}/requests/ownership-transfer`, { contact: "u1@example.test" })).status, 403);
});

test("an owner who deletes their account or is banned: the blood bank is suspended until a new owner is confirmed", async (t) => {
  if (h.skip(t)) return;
  const applications = require("../services/organizations/applications");
  const admin = await h.makeAdmin("platform_admin");
  const { user: owner, orgId, listing, app } = await h.approvedOrg(admin);

  await applications.closeForAccount(owner._id);
  await h.M.User.deleteOne({ _id: owner._id });
  let org = await h.M.Organization.findById(orgId);
  assert.equal(org.status, "suspended");
  assert.equal(org.suspension.code, "owner_left");
  assert.ok(!(await h.publicBankIds()).includes(String(listing._id)));
  // Reinstating without an owner is refused.
  let r = await h.call(await h.makeAdmin(), "POST", h.A(app.id, "/reinstate"), {});
  assert.equal(r.body.code, "NO_OWNER");

  // The platform starts a transfer; the new owner must also show a signed ownership document.
  const heir = await h.makeUser({ email: "heir@example.test" });
  r = await h.call(admin, "POST", `/admin/organizations/${orgId}/ownership-transfer`, { contact: "heir@example.test", note: "Owner closed their account; board appointed a new owner." });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const id = r.body.request.id;
  for (const k of ["cnic_front", "cnic_back"]) await h.call(heir, "PUT", R(id, `/files/${k}`), h.fileForm(h.PNG, "image/png"));
  const accept = { fullName: "Sana Malik", designation: "Chair", cnic: "35202-1111111-1", declarationAccepted: true };
  r = await h.call(heir, "POST", R(id, "/accept"), accept);
  assert.equal(r.body.code, "INCOMPLETE", "the ownership document is required when the platform started it");
  await h.call(heir, "PUT", R(id, "/files/ownership_document"), h.fileForm(h.PDF, "application/pdf"));
  r = await h.call(heir, "POST", R(id, "/accept"), accept);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(admin, "POST", AR(id, "/approve"), { identityVerified: true });
  assert.equal(r.body.request.status, "submitted", "the first admin only proposes");
  r = await h.call(await h.makeAdmin("platform_admin"), "POST", AR(id, "/approve"), { identityVerified: true });
  assert.equal(r.body.request.status, "approved");
  org = await h.M.Organization.findById(orgId);
  assert.equal(org.status, "verified", "back once a new owner is confirmed");
  assert.ok((await h.publicBankIds()).includes(String(listing._id)));

  // A banned owner has the same effect.
  const second = await h.approvedOrg(admin);
  r = await h.call(admin, "POST", `/admin/users/${second.user._id}/ban`, { reason: "Fraud investigation" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await h.M.Organization.findById(second.orgId)).suspension.code, "owner_left");
  assert.equal((await h.M.Membership.findOne({ userId: second.user._id })).status, "revoked");
});

test("the applicant's old listing becomes the verified listing; pending reservations at old listings are closed", async (t) => {
  if (h.skip(t)) return;
  const listing = require("../services/organizations/listing");
  const owner = await h.makeUser();
  const other = await h.makeUser();
  const seeker = await h.makeUser();
  const base = { name: "Old City Bank", orgType: "Independent", timing: "9-5", category: ["Blood bank"], address: "Old Road" };
  const mineOld = await h.M.BloodBank.create({ ...base, user: owner._id, isVerified: true, stock: [{ bloodGroup: "O+", level: "high" }] });
  const othersOld = await h.M.BloodBank.create({ ...base, user: other._id, isVerified: true });

  // A pending reservation from before the change: the owner can't confirm it, and the job closes it.
  const pend = await h.M.Reservation.create({ userId: seeker._id, bankId: mineOld._id, bankName: mineOld.name, bloodGroup: "O+", units: 1, status: "pending" });
  let r = await h.call(owner, "PUT", `/reservations/${pend._id}/respond`, { action: "confirm" });
  assert.equal(r.body.code, "BANK_NOT_VERIFIED");
  const closed = await listing.closeLegacyReservations();
  assert.ok(closed.closed >= 1);
  const after = await h.M.Reservation.findById(pend._id);
  assert.equal(after.status, "cancelled");
  assert.equal(after.closedReason, "bank_reverification");
  assert.ok(await h.M.Notification.exists({ userId: seeker._id, message: /being re-verified/ }));

  // Linking: only the applicant's own old listings are offered or accepted.
  const app0 = await h.readyApp(owner);
  const options = (await h.call(owner, "GET", `/organizations/applications/${app0.id}/legacy-listings`)).body.listings;
  assert.deepEqual(options.map((o) => o.id), [String(mineOld._id)]);
  r = await h.call(owner, "PUT", `/organizations/applications/${app0.id}/legacy-listing`, { listingId: String(othersOld._id) });
  assert.equal(r.body.code, "INVALID");
  await h.call(owner, "DELETE", `/organizations/applications/${app0.id}`);

  const admin = await h.makeAdmin();
  const approved = await h.approvedOrg(admin, { legacyListingId: mineOld._id }, owner);
  assert.equal(String(approved.listing._id), String(mineOld._id), "the old record became the verified listing");
  const converted = await h.M.BloodBank.findById(mineOld._id);
  assert.equal(String(converted.organizationId), approved.orgId);
  assert.equal(converted.stock[0].level, "high", "stock carried over");
  assert.ok((await h.publicBankIds()).includes(String(mineOld._id)));
  assert.ok(!(await h.publicBankIds()).includes(String(othersOld._id)));
  assert.equal(await h.M.BloodBank.countDocuments({ organizationId: approved.org._id }), 1);
});

test("two-person approval can't be switched off by configuration", async (t) => {
  if (h.skip(t)) return;
  const before = process.env.ORG_TWO_PERSON_APPROVAL;
  process.env.ORG_TWO_PERSON_APPROVAL = "off";
  try {
    const admin = await h.makeAdmin();
    const { app } = await h.claimed(admin);
    await h.passAllChecks(admin, app.id);
    await h.passVideo(admin, app.id);
    const r = await h.call(admin, "POST", h.A(app.id, "/approve"), {});
    assert.equal(r.status, 200);
    assert.equal(r.body.application.status, "in_review", "still only proposed");
    assert.equal(r.body.application.twoPersonApproval, true);
  } finally {
    if (before === undefined) delete process.env.ORG_TWO_PERSON_APPROVAL;
    else process.env.ORG_TWO_PERSON_APPROVAL = before;
  }
});
