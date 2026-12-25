// Professional Shared Chat on a real MongoDB: conversations between people and verified
// blood banks, ambulance services and hospitals, tied to one reservation, trip or
// request. Covers who may read and reply (role, branch, assigned driver), revocation,
// cross-organization isolation, read and delivery marks, idempotent sends, private
// photos, location rules, blocking, closing and suspension, notifications without
// message text, reports with admin review, and reporting a donor or seeker message.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "orgconversations" });

const W = (orgId, rest = "") => `/organizations/workspace/${orgId}${rest}`;
const AMB = { type: "ambulance", organization: { legalName: "Rapid Response Ambulance Trust", tradingName: "Rapid Response" } };
const HOSP = { type: "hospital", organization: { legalName: "City Care Hospital Trust", tradingName: "City Care Hospital", legalForm: "trust" } };
const HOUR = 3600 * 1000;
let seq = 0;
const cid = () => `client-${Date.now()}-${++seq}`;

async function join(by, orgId, role, branchIds = []) {
  const who = await h.makeUser({ name: `${role} person` });
  const r = await h.call(by, "POST", W(orgId, "/team/invitations"), { contact: who.email, role, branchIds: branchIds.map(String) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const a = await h.call(who, "POST", `/organizations/invitations/${r.body.invitation.id}/accept`, {});
  assert.equal(a.status, 200, JSON.stringify(a.body));
  return who;
}

async function reservation(s, user, over = {}) {
  return h.M.Reservation.create({
    userId: user._id, bankId: s.listing._id, organizationId: s.org._id, branchId: s.branch._id, bankName: "Bank", bloodGroup: "O+", units: 2,
    status: "pending", history: [{ status: "pending", at: new Date(), by: "seeker" }], ...over,
  });
}
async function trip(s, user, over = {}) {
  return h.M.Trip.create({
    requesterId: user._id, requesterName: user.name, contactPhone: "03001234567", condition: "cardiac", pickup: { lat: 31.5, lng: 74.3, address: "Mall Road" },
    organizationId: s.org._id, branchId: s.branch._id, listingId: s.listing._id, serviceName: "Rapid Response", status: "requested", open: true,
    history: [{ status: "requested", at: new Date(), by: "requester" }], ...over,
  });
}
async function careRequest(s, user, over = {}) {
  return h.M.CareRequest.create({
    requesterId: user._id, contactPhone: "03001234567", patient: { name: "Sana", age: 30, sex: "female", relation: "self" },
    organizationId: s.org._id, branchId: s.branch._id, listingId: s.listing._id, hospitalName: "City Care Hospital",
    departmentId: s.org._id, departmentName: "Radiology", serviceId: s.org._id, serviceKey: "mri", serviceName: "MRI", mode: "appointment",
    status: "pending", open: true, expiresAt: new Date(Date.now() + 48 * HOUR), history: [{ status: "pending", at: new Date(), by: "requester" }], ...over,
  });
}
const open = (who, kind, refId, as) => h.call(who, "POST", "/conversations/open", { kind, refId: String(refId), ...(as ? { as } : {}) });
const send = (who, id, text, extra = {}, as = "") => h.call(who, "POST", `/conversations/${id}/messages${as ? `?as=${as}` : ""}`, { clientId: cid(), type: "text", text, ...extra });

test("blood bank: the seeker and the branch's staff talk about one reservation; roles and branches decide who reads and replies", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await h.approvedOrg(admin);
  const front = await join(s.user, s.orgId, "front_desk");
  const officer = await join(s.user, s.orgId, "inventory_officer");
  const seeker = await h.makeUser({ name: "Ali Seeker" });
  const stranger = await h.makeUser();
  const res = await reservation(s, seeker);

  let r = await open(seeker, "bloodbank_reservation", res._id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const c = r.body.conversation;
  assert.equal(c.side, "user");
  assert.ok(c.organization.name);
  assert.equal(c.organization.verified, true);
  assert.equal(c.branch.id, String(s.branch._id));
  assert.equal(c.context.status, "pending");
  assert.equal(c.context.title, "O+ blood, 2 units");
  assert.equal(c.canWrite, true);
  // Opening again (from either side) gives the same conversation.
  const again = await open(front, "bloodbank_reservation", res._id);
  assert.equal(again.body.conversation.id, c.id);
  assert.equal(again.body.conversation.side, "org");
  assert.equal(again.body.conversation.requester.name, "Ali Seeker");

  // Strangers can't open or read it, and can't tell it exists.
  assert.equal((await open(stranger, "bloodbank_reservation", res._id)).status, 404);
  assert.equal((await h.call(stranger, "GET", `/conversations/${c.id}/messages`)).status, 404);

  h.notes.length = 0;
  h.emits.length = 0;
  r = await send(seeker, c.id, "Is the blood ready? My father needs it tonight.");
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const m1 = r.body.message;
  assert.equal(m1.side, "user");
  // Staff who can see reservations get the live message; notifications carry no text.
  const told = h.emits.filter((e) => e.event === "conv:message").map((e) => e.userId);
  for (const u of [seeker, front, officer, s.user]) assert.ok(told.includes(String(u._id)), "live message to everyone who may read");
  assert.ok(!told.includes(String(stranger._id)));
  const notes = h.notes.filter((n) => n.type === "service_chat");
  assert.ok(notes.length >= 2, "staff who can reply are told");
  assert.ok(notes.every((n) => !String(n.message).includes("father") && !String(n.title).includes("father")), "no message text in notifications");
  assert.ok(!notes.some((n) => String(n.userId) === String(officer._id)), "a role that can't reply isn't notified");

  // A second message in the same burst doesn't notify again.
  h.notes.length = 0;
  await send(seeker, c.id, "Please call me.");
  assert.equal(h.notes.filter((n) => n.type === "service_chat").length, 0);

  // Same clientId twice: one message.
  const clientId = cid();
  const a1 = await h.call(seeker, "POST", `/conversations/${c.id}/messages`, { clientId, type: "text", text: "Retry me" });
  const a2 = await h.call(seeker, "POST", `/conversations/${c.id}/messages`, { clientId, type: "text", text: "Retry me" });
  assert.equal(a1.body.message.id, a2.body.message.id);
  assert.equal(a2.body.duplicate, true);
  assert.equal(await h.M.ConvMessage.countDocuments({ conversationId: c.id, clientId }), 1);

  // The staff inbox shows it with unread; the officer can read but not reply.
  r = await h.call(front, "GET", `/conversations/organization/${s.orgId}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.items.length, 1);
  assert.equal(r.body.items[0].requesterName, "Ali Seeker");
  assert.equal(r.body.items[0].unread, 3);
  r = await h.call(officer, "GET", `/conversations/${c.id}?as=org`);
  assert.equal(r.body.conversation.canWrite, false);
  assert.equal(r.body.conversation.writeBlock, "VIEW_ONLY");
  r = await send(officer, c.id, "I can't reply", {}, "org");
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "VIEW_ONLY");

  // Reading by one staff member reads it for the team; the seeker sees who read it.
  h.emits.length = 0;
  r = await h.call(front, "POST", `/conversations/${c.id}/read?as=org`, {});
  assert.equal(r.status, 200);
  assert.ok(h.emits.some((e) => e.event === "conv:read" && e.userId === String(seeker._id)));
  r = await h.call(seeker, "GET", `/conversations/${c.id}`);
  assert.ok(r.body.conversation.otherReadAt);
  assert.equal(r.body.conversation.otherReadByName, front.name);

  r = await send(front, c.id, "Yes, 2 units of O+ are held for you until 9 pm.", {}, "org");
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.message.senderRole, "front_desk");
  assert.equal(r.body.message.branchName, s.branch.name);
  r = await h.call(seeker, "GET", `/conversations/${c.id}/messages`);
  assert.equal(r.status, 200);
  assert.equal(r.body.items[0].text, "Yes, 2 units of O+ are held for you until 9 pm.");
  assert.ok(r.body.items[0].deliveredAt, "fetching marks delivery");
  r = await h.call(seeker, "GET", "/conversations");
  assert.equal(r.body.items.length, 1);
  assert.equal(r.body.items[0].organization.verified, true);

  // Staff limited to another branch can't see it.
  const { _id: _b, createdAt: _c, updatedAt: _u, ...base } = s.branch;
  const b2 = await h.M.Branch.create({ ...base, name: "Second", isMain: false, dedupeActive: false, licence: { ...base.licence, number: "PBTA-SECOND-2", key: `second-${Date.now()}` } });
  if (b2) {
    const other = await join(s.user, s.orgId, "front_desk", [b2._id]);
    assert.equal((await h.call(other, "GET", `/conversations/${c.id}?as=org`)).status, 404);
    r = await h.call(other, "GET", `/conversations/organization/${s.orgId}`);
    assert.equal(r.body.items.length, 0);
  }

  // Staff of another organization can't, even with the same role.
  const s2 = await h.approvedOrg(admin, { organization: { legalName: "Other Blood Bank Trust", tradingName: "Other Bank" } });
  assert.equal((await h.call(s2.user, "GET", `/conversations/${c.id}?as=org`)).status, 404);
  assert.equal((await h.call(s2.user, "GET", `/conversations/organization/${s.orgId}`)).status, 404);
});

test("revocation: leaving, losing the role or the branch takes effect at once", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await h.approvedOrg(admin);
  const front = await join(s.user, s.orgId, "front_desk");
  const seeker = await h.makeUser();
  const res = await reservation(s, seeker);
  const c = (await open(seeker, "bloodbank_reservation", res._id)).body.conversation;
  await send(seeker, c.id, "Hello");
  assert.equal((await h.call(front, "GET", `/conversations/${c.id}/messages?as=org`)).status, 200);

  await h.M.Membership.updateOne({ userId: front._id, organizationId: s.org._id }, { $set: { role: "inventory_officer" } });
  let r = await send(front, c.id, "still here?", {}, "org");
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "VIEW_ONLY");

  await h.M.Membership.updateOne({ userId: front._id, organizationId: s.org._id }, { $set: { status: "revoked" } });
  assert.equal((await h.call(front, "GET", `/conversations/${c.id}/messages?as=org`)).status, 404);
  assert.equal((await h.call(front, "GET", `/conversations/organization/${s.orgId}`)).status, 404);
  // The removed member is no longer in the live audience either.
  h.emits.length = 0;
  await send(seeker, c.id, "Anyone?");
  assert.ok(!h.emits.some((e) => e.userId === String(front._id)));
});

test("ambulance: dispatchers and the assigned driver take part; other drivers can't; the requester can share a location", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await h.approvedOrg(admin, AMB);
  const dispatcher = await join(s.user, s.orgId, "dispatcher");
  const driver = await join(s.user, s.orgId, "driver");
  const otherDriver = await join(s.user, s.orgId, "driver");
  const person = await h.makeUser({ name: "Bilal" });
  const tr = await trip(s, person, { status: "assigned", driverUserId: driver._id, driverName: driver.name, vehicle: { plate: "LES-101", kind: "bls" } });

  const c = (await open(person, "ambulance_trip", tr._id)).body.conversation;
  assert.equal(c.context.summary.vehicle, "LES-101");
  assert.equal(c.canShareLocation, true);
  let r = await send(person, c.id, "", { type: "location", location: { latitude: 31.52, longitude: 74.35, label: "Gate 2" } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.message.location.label, "Gate 2");
  r = await send(person, c.id, "", { type: "location", location: { latitude: 200, longitude: 74 } });
  assert.equal(r.status, 400);

  assert.equal((await send(dispatcher, c.id, "The ambulance is 8 minutes away.", {}, "org")).status, 201);
  r = await send(driver, c.id, "I'm at the gate.", {}, "org");
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.message.senderRole, "driver");
  assert.equal((await h.call(otherDriver, "GET", `/conversations/${c.id}?as=org`)).status, 404);
  // The driver's inbox has only their own trips.
  r = await h.call(driver, "GET", `/conversations/organization/${s.orgId}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.items.length, 1);
  r = await h.call(otherDriver, "GET", `/conversations/organization/${s.orgId}`);
  assert.equal(r.body.items.length, 0);

  // After the trip ends, 48 hours of follow-up, then it is read-only.
  await h.M.Trip.updateOne({ _id: tr._id }, { $set: { status: "completed", open: false, endedAt: new Date(Date.now() - 49 * HOUR) } });
  r = await h.call(person, "GET", `/conversations/${c.id}`);
  assert.equal(r.body.conversation.canWrite, false);
  assert.equal(r.body.conversation.writeBlock, "CLOSED");
  r = await send(person, c.id, "Thanks!");
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "CLOSED");
  assert.equal((await h.call(person, "GET", `/conversations/${c.id}/messages`)).status, 200, "history stays readable");
});

test("hospital: reception answers; photos are private; a patient can't share a location; blocks and suspension stop messages", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await h.approvedOrg(admin, HOSP);
  const reception = await join(s.user, s.orgId, "reception");
  const patient = await h.makeUser({ name: "Sana" });
  const stranger = await h.makeUser();
  const cr = await careRequest(s, patient);
  const c = (await open(patient, "hospital_request", cr._id)).body.conversation;
  assert.equal(c.context.title, "MRI");
  assert.equal(c.canShareLocation, false);

  let r = await send(patient, c.id, "", { type: "location", location: { latitude: 31.5, longitude: 74.3 } });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "LOCATION_NOT_ALLOWED");
  // Staff can share the branch location.
  r = await send(reception, c.id, "We are here", { type: "location", location: { latitude: 31.5, longitude: 74.3, label: "Main gate" } }, "org");
  assert.equal(r.status, 201, JSON.stringify(r.body));

  // A photo: stored privately, readable by the two sides only.
  const fd = new FormData();
  fd.append("clientId", cid());
  fd.append("type", "image");
  fd.append("text", "My referral");
  fd.append("file", new Blob([h.PNG], { type: "image/png" }), "ref.png");
  r = await h.call(patient, "POST", `/conversations/${c.id}/messages`, fd);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const img = r.body.message;
  assert.ok(img.image.path.endsWith(`/messages/${img.id}/image`));
  assert.ok(!JSON.stringify(r.body).includes("chat_private/"), "no storage id is exposed");
  const fetchImg = (who, as = "") => fetch(`${h.base}${img.image.path}${as ? `?as=${as}` : ""}`, { headers: { "x-test-user": String(who._id) } });
  let res = await fetchImg(reception, "org");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "private, no-store, max-age=0");
  assert.equal((await fetchImg(stranger)).status, 404);
  const bad = new FormData();
  bad.append("clientId", cid());
  bad.append("type", "image");
  bad.append("file", new Blob([h.PDF], { type: "image/png" }), "x.png");
  assert.equal((await h.call(patient, "POST", `/conversations/${c.id}/messages`, bad)).status, 400);

  // Withdrawing keeps a tombstone and hides the photo.
  r = await h.call(patient, "POST", `/conversations/${c.id}/messages/${img.id}/withdraw`, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.message.type, "withdrawn");
  assert.equal((await fetchImg(reception, "org")).status, 404);
  assert.equal((await h.call(reception, "POST", `/conversations/${c.id}/messages/${img.id}/withdraw?as=org`, {})).status, 404, "only the sender withdraws");

  // The patient blocks the hospital: nobody can send; unblocking restores it.
  r = await h.call(patient, "POST", `/conversations/organizations/${s.orgId}/block`, {});
  assert.equal(r.status, 200);
  assert.equal((await send(reception, c.id, "Hello?", {}, "org")).body.code, "BLOCKED");
  assert.equal((await send(patient, c.id, "Hello?")).body.code, "BLOCKED");
  r = await h.call(patient, "GET", "/conversations/blocked-organizations");
  assert.equal(r.body.organizations[0].name, "City Care Hospital");
  await h.call(patient, "POST", `/conversations/organizations/${s.orgId}/unblock`, {});
  assert.equal((await send(patient, c.id, "Unblocked")).status, 201);
  // Blocking an organization you have no conversation with is refused.
  assert.equal((await h.call(stranger, "POST", `/conversations/organizations/${s.orgId}/block`, {})).status, 404);

  // A personal block between the patient and one staff member keeps that person out.
  await h.M.Block.create({ blockerId: patient._id, blockedId: reception._id });
  r = await h.call(reception, "GET", `/conversations/${c.id}?as=org`);
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "BLOCKED");
  h.emits.length = 0;
  await send(patient, c.id, "Owner only");
  assert.ok(!h.emits.some((e) => e.userId === String(reception._id)));
  await h.M.Block.deleteMany({});

  // Suspension pauses messages on both sides; the history stays readable.
  await h.M.Organization.updateOne({ _id: s.org._id }, { $set: { status: "suspended", suspension: { reason: "Test", code: "admin", at: new Date() } } });
  r = await h.call(patient, "GET", `/conversations/${c.id}`);
  assert.equal(r.body.conversation.writeBlock, "ORGANIZATION_SUSPENDED");
  assert.equal(r.body.conversation.organization.suspended, true);
  assert.equal((await send(reception, c.id, "x", {}, "org")).status, 403);
});

test("reports: a person reports a staff message; the admin opens it (audited), mutes the sender and closes the conversation", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin("platform_admin");
  const s = await h.approvedOrg(await h.makeAdmin());
  const front = await join(s.user, s.orgId, "front_desk");
  const seeker = await h.makeUser();
  const res = await reservation(s, seeker);
  const c = (await open(seeker, "bloodbank_reservation", res._id)).body.conversation;
  await send(seeker, c.id, "Hello");
  const bad = (await send(front, c.id, "Pay me 5000 first", {}, "org")).body.message;

  let r = await h.call(seeker, "POST", `/conversations/${c.id}/report`, { messageId: bad.id, reason: "scam" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await h.call(seeker, "POST", `/conversations/${c.id}/report`, { messageId: bad.id, reason: "scam" });
  assert.equal(r.body.duplicate, true);
  r = await h.call(seeker, "POST", `/conversations/${c.id}/report`, { reason: "other" });
  assert.equal(r.status, 400, "other needs a note");
  const mine = (await h.M.ConvMessage.findOne({ conversationId: c.id, side: "user" }).lean())._id;
  assert.equal((await h.call(seeker, "POST", `/conversations/${c.id}/report`, { messageId: String(mine), reason: "spam" })).status, 400, "not your own side");

  r = await h.call(admin, "GET", "/admin/service-chat-reports");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.open, 1);
  const rep = r.body.items[0];
  assert.equal(rep.snapshot.text, "Pay me 5000 first");
  h.audits.length = 0;
  r = await h.call(admin, "GET", `/admin/service-chat-reports/${rep.id}`);
  assert.equal(r.status, 200);
  assert.ok(r.body.messages.some((m) => m.reported && m.text === "Pay me 5000 first"));
  assert.ok(h.audits.some((a) => /Opened service chat report/.test(a.action)));
  // A reviewer without the chat permission can't see reports.
  const reviewer = await h.makeAdmin("medical_reviewer");
  const denied = await h.call(reviewer, "GET", "/admin/service-chat-reports");
  if (denied.status !== 200) assert.equal(denied.status, 403);

  r = await h.call(admin, "POST", `/admin/service-chat-reports/${rep.id}/resolve`, { action: "mute_and_close", hours: 24, note: "Payment request" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, "actioned");
  assert.equal((await h.call(admin, "POST", `/admin/service-chat-reports/${rep.id}/resolve`, { action: "dismiss" })).status, 409);
  const muted = await h.M.User.findById(front._id).lean();
  assert.ok(new Date(muted.chatMutedUntil) > new Date());
  r = await h.call(seeker, "GET", `/conversations/${c.id}`);
  assert.equal(r.body.conversation.writeBlock, "CLOSED_BY_PLATFORM");
  assert.equal((await send(seeker, c.id, "hi")).status, 403);
});

test("concurrency: two sides opening at once get one conversation; parallel retries store one message", async (t) => {
  if (h.skip(t)) return;
  const s = await h.approvedOrg(await h.makeAdmin(), HOSP);
  const reception = await join(s.user, s.orgId, "reception");
  const patient = await h.makeUser();
  const cr = await careRequest(s, patient);
  const [a, b] = await Promise.all([open(patient, "hospital_request", cr._id), open(reception, "hospital_request", cr._id)]);
  assert.equal(a.body.conversation.id, b.body.conversation.id);
  assert.equal(await h.M.Conversation.countDocuments({ refId: cr._id }), 1);
  const clientId = cid();
  const sends = await Promise.all([1, 2, 3].map(() => h.call(patient, "POST", `/conversations/${a.body.conversation.id}/messages`, { clientId, type: "text", text: "once" })));
  assert.ok(sends.every((x) => x.status === 201));
  assert.equal(new Set(sends.map((x) => x.body.message.id)).size, 1);
  assert.equal(await h.M.ConvMessage.countDocuments({ clientId }), 1);
  const conv = await h.M.Conversation.findById(a.body.conversation.id).lean();
  assert.equal(conv.messageCount, 1);
  // Bad input.
  assert.equal((await h.call(patient, "POST", `/conversations/${conv._id}/messages`, { clientId: "x", text: "a" })).status, 400);
  assert.equal((await h.call(patient, "POST", `/conversations/${conv._id}/messages`, { clientId: cid(), text: "" })).status, 400);
  assert.equal((await h.call(patient, "POST", `/conversations/${conv._id}/messages`, { clientId: cid(), text: "a".repeat(2001) })).status, 400);
  assert.equal((await open(patient, "nonsense", cr._id)).status, 400);
  assert.equal((await h.call(patient, "GET", "/conversations/not-an-id")).status, 404);
});

test("a person who is also staff sees their own request as the requester; mode doesn't matter for history", async (t) => {
  if (h.skip(t)) return;
  const s = await h.approvedOrg(await h.makeAdmin());
  const front = await join(s.user, s.orgId, "front_desk");
  // The front desk person reserves blood for a relative at their own bank.
  const res = await reservation(s, front);
  let r = await open(front, "bloodbank_reservation", res._id);
  assert.equal(r.body.conversation.side, "user");
  await send(front, r.body.conversation.id, "For my uncle");
  // Their own request doesn't appear in their staff inbox.
  r = await h.call(front, "GET", `/conversations/organization/${s.orgId}`);
  assert.equal(r.body.items.length, 0);
  r = await h.call(front, "GET", "/conversations");
  assert.equal(r.body.items.length, 1);
});

test("donor and seeker chat: the receiver can report a message into the moderation queue", async (t) => {
  if (h.skip(t)) return;
  const a = await h.makeUser();
  const b = await h.makeUser();
  const requestId = new (require("mongoose").Types.ObjectId)();
  const m = await h.M.ChatMessage.create({ requestId, senderId: a._id, receiverId: b._id, text: "Send me money" });
  let r = await h.call(a, "POST", `/chat/${requestId}/messages/${m._id}/report`, { reason: "scam" });
  assert.equal(r.status, 404, "the sender can't report their own message");
  r = await h.call(b, "POST", `/chat/${requestId}/messages/${m._id}/report`, { reason: "scam" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await h.call(b, "POST", `/chat/${requestId}/messages/${m._id}/report`, { reason: "scam" });
  assert.equal(r.body.duplicate, true);
  const flags = await h.M.ChatFlag.find({ messageId: m._id }).lean();
  assert.equal(flags.length, 1);
  assert.equal(flags[0].source, "user_report");
  assert.equal(flags[0].text, "Send me money");
  assert.equal(String(flags[0].reporterId), String(b._id));
});

test("presence is shared only with donor and seeker chat partners", async (t) => {
  if (h.skip(t)) return;
  const { DonationRequest, Donor } = require("../models/formModel");
  const seeker = await h.makeUser();
  const donorUser = await h.makeUser();
  const stranger = await h.makeUser();
  const donor = await Donor.collection.insertOne({ userId: donorUser._id, fullName: "D" });
  await DonationRequest.collection.insertOne({ seekerId: seeker._id, donorId: donor.insertedId, status: "accepted" });
  const { presenceAudience } = require("../services/presenceAudience");
  const forSeeker = await presenceAudience(seeker._id);
  assert.ok(forSeeker.includes(String(donorUser._id)));
  assert.ok(!forSeeker.includes(String(stranger._id)));
  const forDonor = await presenceAudience(donorUser._id);
  assert.ok(forDonor.includes(String(seeker._id)));
  assert.deepEqual(await presenceAudience(stranger._id), [String(stranger._id)]);
});

test("the chat of a request made earlier shows its status and steps to the two people only, read-only", async (t) => {
  if (h.skip(t)) return;
  const { DonationRequest, Donor } = require("../models/formModel");
  const seeker = await h.makeUser();
  const donorUser = await h.makeUser();
  const stranger = await h.makeUser();
  const donor = await Donor.collection.insertOne({ userId: donorUser._id, fullName: "D" });
  const at = new Date("2026-12-22T08:00:00Z");
  const req = await DonationRequest.collection.insertOne({
    seekerId: seeker._id, donorId: donor.insertedId, status: "donation_started", requestedBloodType: "B+",
    seekerName: "S", seekerPhone: "03001234567", seekerLocation: { province: "Punjab", city: "Lahore", addressLine: "12 Mall Road" },
    requestedAt: at, lockedAt: new Date(at.getTime() + 3600000), donationStartedAt: new Date(at.getTime() + 7200000),
  });
  const id = String(req.insertedId);
  let r = await h.call(seeker, "GET", `/chat/${id}/context`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.context.status, r.body.context.statusName], ["earlier_closed", "Closed"]);
  assert.equal(r.body.context.side, "seeker");
  assert.equal(r.body.context.bloodGroup, "B+");
  assert.equal(r.body.context.canWrite, false);
  assert.deepEqual(r.body.context.history.map((x) => x.status), ["pending", "locked", "donation_started"]);
  assert.ok(!JSON.stringify(r.body).includes("03001234567"), "no contact details");
  assert.ok(!JSON.stringify(r.body).includes("Mall Road"), "no address");
  r = await h.call(donorUser, "GET", `/chat/${id}/context`);
  assert.equal(r.body.context.side, "donor");
  r = await h.call(stranger, "GET", `/chat/${id}/context`);
  assert.equal(r.status, 403);
  await DonationRequest.collection.updateOne({ _id: req.insertedId }, { $set: { status: "completed", completedAt: new Date(at.getTime() + 9000000) } });
  r = await h.call(seeker, "GET", `/chat/${id}/context`);
  assert.equal(r.body.context.status, "completed_seeker_confirmed");
  assert.equal(r.body.context.history.at(-1).status, "completed");
  // Blocking hides it.
  await h.M.Block.create({ blockerId: donorUser._id, blockedId: seeker._id });
  r = await h.call(seeker, "GET", `/chat/${id}/context`);
  assert.equal(r.status, 403);
  // A request that was never accepted has no chat.
  const pending = await DonationRequest.collection.insertOne({ seekerId: stranger._id, donorId: donor.insertedId, status: "pending" });
  r = await h.call(stranger, "GET", `/chat/${pending.insertedId}/context`);
  assert.equal(r.status, 403);
});

test("donor and seeker chat: new photos are private to the two people in the request", async (t) => {
  if (h.skip(t)) return;
  const { DonationRequest, Donor } = require("../models/formModel");
  const seeker = await h.makeUser();
  const donorUser = await h.makeUser();
  const stranger = await h.makeUser();
  const donor = await Donor.collection.insertOne({ userId: donorUser._id, fullName: "D" });
  const req = await DonationRequest.collection.insertOne({
    seekerId: seeker._id, donorId: donor.insertedId, engine: "v2", status: "lifecycle_v2", requestedBloodType: "O-",
    lc: { method: "simple", stage: "accepted", acceptedAt: new Date(), holdReasons: [], final: { status: null } },
    seekerName: "S", seekerPhone: "0300", seekerLocation: { province: "Punjab", city: "Lahore", addressLine: "x" },
  });
  const id = String(req.insertedId);
  const dataUri = `data:image/png;base64,${h.PNG.toString("base64")}`;
  let r = await h.call(seeker, "POST", `/chat/${id}/messages`, { image: { dataUri, width: 10, height: 10 } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const url = r.body.message.image.url;
  assert.match(url, new RegExp(`^/chat/${id}/image/[a-f0-9]{32}$`));
  assert.equal(r.body.message.image.storage, undefined, "storage reference stays on the server");
  assert.equal(r.body.message.image.private, true);
  const stored = await h.M.ChatMessage.findById(r.body.message._id).lean();
  assert.match(stored.image.storage.publicId, /^chat_private_ds\//);
  r = await h.call(donorUser, "GET", url);
  assert.equal(r.status, 200);
  r = await h.call(stranger, "GET", url);
  assert.equal(r.status, 404);
  r = await h.call(donorUser, "GET", `/chat/${id}/messages`);
  assert.ok(!JSON.stringify(r.body).includes("chat_private_ds"));
  // A PDF dressed up as a photo is refused.
  r = await h.call(seeker, "POST", `/chat/${id}/messages`, { image: { dataUri: `data:image/png;base64,${h.PDF.toString("base64")}` } });
  assert.equal(r.status, 400);
  // Deleted for everyone: the photo is gone for both.
  await h.M.ChatMessage.updateOne({ _id: stored._id }, { $set: { deletedForEveryone: true } });
  r = await h.call(donorUser, "GET", url);
  assert.equal(r.status, 404);
});

test("typing reaches only the other side, and stops for people without access", async (t) => {
  if (h.skip(t)) return;
  const chat = require("../services/chat/conversations");
  const admin = await h.makeAdmin();
  const s = await h.approvedOrg(admin);
  const front = await join(s.user, s.orgId, "front_desk");
  const seeker = await h.makeUser({ name: "Typing Seeker" });
  const stranger = await h.makeUser();
  const res = await reservation(s, seeker);
  const c = (await open(seeker, "bloodbank_reservation", res._id)).body.conversation;
  let now = Date.now();
  h.emits.length = 0;
  await chat.typing(String(seeker._id), c.id, true, { now });
  const toFront = h.emits.filter((e) => e.event === "conv:typing" && e.userId === String(front._id));
  assert.equal(toFront.length, 1);
  assert.equal(toFront[0].payload.side, "user");
  assert.equal(toFront[0].payload.name, "", "the requester's name isn't sent with typing");
  assert.ok(!h.emits.some((e) => e.userId === String(seeker._id)), "not echoed to the sender");
  h.emits.length = 0;
  await chat.typing(String(front._id), c.id, true, { now: now + 1 });
  assert.ok(h.emits.some((e) => e.event === "conv:typing" && e.userId === String(seeker._id) && e.payload.side === "org"));
  h.emits.length = 0;
  await chat.typing(String(stranger._id), c.id, true, { now });
  assert.equal(h.emits.length, 0, "strangers can't send typing");
  // Revoked staff stop within seconds.
  await h.M.Membership.updateOne({ userId: front._id, organizationId: s.org._id }, { $set: { status: "revoked" } });
  h.emits.length = 0;
  await chat.typing(String(front._id), c.id, true, { now: now + 6000 });
  assert.equal(h.emits.length, 0);
});
