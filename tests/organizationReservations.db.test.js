// F8 reservations on a real MongoDB: seeker limits, staff roles and branches, confirm with
// a hold, decline with a reason, hand-over, no-shows, cancelling, races, and the expiry timer.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const h = require("./helpers/orgHarness")({ dbName: "orgreservations" });

const W = (orgId, rest = "") => `/organizations/workspace/${orgId}${rest}`;
const RS = (orgId, id = "", rest = "") => W(orgId, `/reservations${id ? `/${id}` : ""}${rest}`);
const oid = (x) => new mongoose.Types.ObjectId(String(x));
const reserve = (who, listing, over = {}) => h.call(who, "POST", "/reservations", { bankId: String(listing._id), bloodGroup: "O+", units: 2, ...over });

test("seeker asks, staff confirm with a hold, hand over", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, org, branch, listing } = await h.approvedOrg(admin);
  const desk = await h.makeUser({ name: "Desk Person" });
  const officer = await h.makeUser();
  await h.M.Membership.create({ organizationId: org._id, userId: desk._id, role: "front_desk", status: "active", branchIds: [] });
  await h.M.Membership.create({ organizationId: org._id, userId: officer._id, role: "inventory_officer", status: "active", branchIds: [] });
  const seeker = await h.makeUser({ name: "Sana Seeker" });

  // Validation and the organization's own staff.
  let r = await reserve(seeker, listing, { units: 50, neededBy: h.day(60) });
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.units && r.body.errors.neededBy);
  r = await reserve(desk, listing);
  assert.equal(r.body.code, "OWN_ORGANIZATION");

  h.notes.length = 0;
  r = await reserve(seeker, listing, { note: "Ward 4, Mayo Hospital", neededBy: h.day(1) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.reservation.id;
  assert.equal(r.body.reservation.bank, null, "contact details only after confirming");
  const told = h.notes.filter((n) => n.title === "New blood reservation").map((n) => String(n.userId)).sort();
  assert.deepEqual(told, [String(user._id), String(desk._id), String(officer._id)].sort(), "everyone who sees reservations at the branch");
  r = await reserve(seeker, listing);
  assert.equal(r.body.code, "DUPLICATE");

  // Staff list: the inventory officer sees no phone and can't answer.
  r = await h.call(officer, "GET", RS(orgId));
  assert.equal(r.status, 200);
  assert.equal(r.body.items[0].requesterPhone, "");
  assert.equal(r.body.canManage, false);
  r = await h.call(officer, "POST", RS(orgId, id, "/confirm"), {});
  assert.equal(r.status, 403);
  r = await h.call(desk, "GET", RS(orgId));
  assert.ok(r.body.items[0].requesterPhone);
  assert.equal(r.body.items[0].note, "Ward 4, Mayo Hospital");

  r = await h.call(desk, "POST", RS(orgId, id, "/confirm"), { holdHours: 100 });
  assert.ok(r.body.errors.holdHours);
  r = await h.call(desk, "POST", RS(orgId, id, "/confirm"), { holdHours: 12, note: "Bring CNIC" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reservation.status, "confirmed");
  r = await h.call(desk, "POST", RS(orgId, id, "/decline"), { reason: "no_stock" });
  assert.equal(r.body.code, "STALE", "already answered");

  r = await h.call(seeker, "GET", "/reservations/mine");
  const mine = r.body.reservations[0];
  assert.equal(mine.status, "confirmed");
  assert.ok(mine.bank && mine.bank.phone !== undefined, "contact details after confirming");
  assert.equal(mine.staffNote, "Bring CNIC");

  r = await h.call(user, "POST", RS(orgId, id, "/fulfil"), {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reservation.status, "fulfilled");
  r = await h.call(desk, "GET", RS(orgId, id));
  assert.deepEqual(r.body.reservation.history.map((x) => x.status), ["pending", "confirmed", "fulfilled"]);
  assert.equal(r.body.reservation.history[1].byName, "Desk Person");
  const feed = (await h.call(user, "GET", W(orgId, "/activity"))).body.items.map((x) => x.type);
  assert.ok(feed.includes("reservation_fulfilled"));
});

test("decline needs a reason, seekers can cancel a hold, limits, branch scope", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, org, listing } = await h.approvedOrg(admin);
  const elsewhere = await h.makeUser();
  await h.M.Membership.create({ organizationId: org._id, userId: elsewhere._id, role: "front_desk", status: "active", branchIds: [new mongoose.Types.ObjectId()] });
  const seeker = await h.makeUser();

  let r = await reserve(seeker, listing, { bloodGroup: "A+" });
  const a = r.body.reservation.id;
  r = await h.call(elsewhere, "GET", RS(orgId, a));
  assert.equal(r.status, 403, "not their branch");
  r = await h.call(elsewhere, "GET", RS(orgId));
  assert.equal(r.body.items.length, 0);
  r = await h.call(user, "POST", RS(orgId, a, "/decline"), { reason: "other" });
  assert.ok(r.body.errors.note);
  h.notes.length = 0;
  r = await h.call(user, "POST", RS(orgId, a, "/decline"), { reason: "no_stock" });
  assert.equal(r.status, 200);
  const note = h.notes.find((n) => String(n.userId) === String(seeker._id));
  assert.match(note.link, /group=A%2B/, "points the seeker to other blood banks with that group");

  r = await reserve(seeker, listing, { bloodGroup: "B+" });
  const b = r.body.reservation.id;
  await h.call(user, "POST", RS(orgId, b, "/confirm"), {});
  h.notes.length = 0;
  r = await h.call(seeker, "PUT", `/reservations/${b}/cancel`, {});
  assert.equal(r.status, 200);
  assert.ok(h.notes.some((n) => n.title === "Reservation cancelled" && String(n.userId) === String(user._id)), "staff are told a hold was released");
  r = await h.call(user, "POST", RS(orgId, b, "/no-show"), {});
  assert.equal(r.body.code, "STALE");

  for (const g of ["O-", "A-", "B-", "AB+", "AB-"]) assert.equal((await reserve(seeker, listing, { bloodGroup: g })).status, 201);
  r = await reserve(seeker, listing, { bloodGroup: "O+" });
  assert.equal(r.body.code, "TOO_MANY_OPEN");

  // Suspended: staff can look but not answer.
  await h.M.Organization.updateOne({ _id: org._id }, { $set: { status: "suspended", suspension: { reason: "x", code: "admin", at: new Date() } } });
  const open = (await h.call(user, "GET", RS(orgId))).body;
  assert.equal(open.canManage, false);
  r = await h.call(user, "POST", RS(orgId, open.items[0].id, "/confirm"), {});
  assert.equal(r.status, 423);
});

test("two staff answering at once: one wins; the timer closes unanswered and lapsed holds", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const { user, orgId, org, listing } = await h.approvedOrg(admin);
  const desk = await h.makeUser();
  await h.M.Membership.create({ organizationId: org._id, userId: desk._id, role: "front_desk", status: "active", branchIds: [] });
  const seeker = await h.makeUser();
  let r = await reserve(seeker, listing);
  const id = r.body.reservation.id;
  const both = await Promise.all([
    h.call(user, "POST", RS(orgId, id, "/confirm"), {}),
    h.call(desk, "POST", RS(orgId, id, "/decline"), { reason: "no_stock" }),
  ]);
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);

  const reservations = require("../services/organizations/reservations");
  r = await reserve(seeker, listing, { bloodGroup: "A+" });
  const waiting = r.body.reservation.id;
  await h.M.Reservation.collection.updateOne({ _id: oid(waiting) }, { $set: { createdAt: new Date(Date.now() - 25 * 3600e3) } });
  const held = (await h.M.Reservation.findById(id).lean()).status === "confirmed" ? id : null;
  if (held) await h.M.Reservation.collection.updateOne({ _id: oid(held) }, { $set: { holdUntil: new Date(Date.now() - 3 * 3600e3) } });
  h.notes.length = 0;
  const out = await reservations.expireDue();
  assert.equal(out.expired, held ? 2 : 1);
  const w = await h.M.Reservation.findById(waiting).lean();
  assert.equal(w.status, "expired");
  assert.equal(w.closedReason, "not_answered");
  assert.ok(h.notes.some((n) => String(n.userId) === String(seeker._id) && n.title === "No answer from the blood bank"));
  assert.equal((await reservations.expireDue()).expired, 0, "safe to run again");
});
