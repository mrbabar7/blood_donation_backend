// Ambulance Services on a real MongoDB: registration with Rescue 1122 as the authority,
// ambulance staff roles, fleet and drivers, the platform vehicle check, emergency
// requests, dispatch (atomic), driver steps and tracking, expiry, closing and suspension,
// and admin oversight (no phones or addresses).
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/orgHarness")({ dbName: "orgambulance" });

const W = (orgId, rest = "") => `/organizations/workspace/${orgId}${rest}`;
const T = (orgId, id = "", rest = "") => W(orgId, `/trips${id ? `/${id}` : ""}${rest}`);
const AMB = { type: "ambulance", organization: { legalName: "Rapid Response Ambulance Trust", tradingName: "Rapid Response" } };
let plateSeq = 100;

async function join(by, orgId, role) {
  const who = await h.makeUser({ name: `${role} person` });
  const r = await h.call(by, "POST", W(orgId, "/team/invitations"), { contact: who.email, role });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const a = await h.call(who, "POST", `/organizations/invitations/${r.body.invitation.id}/accept`, {});
  assert.equal(a.status, 200, JSON.stringify(a.body));
  return who;
}

const vehicleBody = (branchId, over = {}) => {
  plateSeq += 1;
  return { branchId: String(branchId), plate: `LES-${plateSeq}`, kind: "bls", equipment: ["oxygen", "stretcher"], registrationNumber: `R1122/${plateSeq}`, registrationExpiry: h.day(200), ...over };
};

/** An approved ambulance service with a checked vehicle, a dispatcher and an on-duty driver. */
async function readyService(admin) {
  const s = await h.approvedOrg(admin, AMB);
  const dispatcher = await join(s.user, s.orgId, "dispatcher");
  const driver = await join(s.user, s.orgId, "driver");
  let r = await h.call(s.user, "POST", W(s.orgId, "/fleet/vehicles"), vehicleBody(s.branch._id));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const vehicle = r.body.vehicle;
  r = await h.call(admin, "POST", `/admin/ambulance-oversight/vehicles/${vehicle.id}/verify`, { result: "verified", method: "pes_phone" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(s.user, "POST", W(s.orgId, `/fleet/vehicles/${vehicle.id}/status`), { status: "available" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(s.user, "PUT", W(s.orgId, `/fleet/drivers/${driver._id}/licence`), { licenceNumber: "LHR-123456", licenceExpiry: h.day(300), seenOriginal: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(driver, "POST", W(s.orgId, `/fleet/drivers/${driver._id}/duty`), { onDuty: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { ...s, dispatcher, driver, vehicle };
}

const ask = (who, listing, over = {}) =>
  h.call(who, "POST", "/organizations/ambulance-trips", {
    listingId: String(listing._id),
    condition: "accident",
    contactPhone: "0300 1234567",
    patientName: "Ali",
    pickup: { address: "12 Canal Road, Lahore", lat: 31.5, lng: 74.3 },
    destination: { address: "Services Hospital, Lahore" },
    ...over,
  });

test("an ambulance service registers with Rescue 1122 as the authority and gets a bookable listing; old listings stay phone-only", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const legacyOwner = await h.makeUser();
  const legacy = await h.M.Ambulance.create({
    user: legacyOwner._id, name: "Old Ambulance", orgType: "Private", timing: "24 hours", startTime: new Date(), endTime: new Date(),
    phone: "0300 7654321", category: ["Ambulance"], operatingDays: ["Mon"], address: "Old Road, Lahore", isVerified: true,
  });
  const cfg = await h.call(null, "GET", "/organizations/config");
  assert.ok(cfg.body.config.openTypes.includes("ambulance"));

  // The licence check needs a Rescue 1122 method, not a PBTA one.
  const { app } = await h.claimed(admin, AMB);
  for (const key of ["licence_details", "licence_document", "legal_registration", "representative_identity"]) {
    await h.call(admin, "PUT", h.A(app.id, `/checks/${key}`), { result: "passed" });
  }
  let r = await h.call(admin, "PUT", h.A(app.id, "/checks/licence_pbta"), { result: "passed", method: "pbta_website" });
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.method);
  // The review queue says the type and can be narrowed to it.
  r = await h.call(admin, "GET", "/admin/organization-applications?tab=in_review&type=ambulance");
  assert.equal(r.status, 200);
  assert.ok(r.body.items.length >= 1 && r.body.items.every((x) => x.type === "ambulance"));
  r = await h.call(admin, "GET", `/admin/organization-applications/${app.id}`);
  assert.equal(r.body.application.type, "ambulance");
  assert.equal(r.body.application.licence.authority.code, "PES");

  const s = await h.approvedOrg(admin, AMB);
  assert.equal(s.org.type, "ambulance");
  assert.ok(s.listing, "listing in the ambulance directory");
  assert.equal(s.listing.formType, "ambulance");
  assert.deepEqual(s.listing.category, ["Ambulance"]);
  assert.ok(h.notes.some((n) => /Your ambulance service is verified/.test(n.title || "")));

  require("../utils/ttlCache").clear();
  r = await h.call(null, "GET", "/forms/ambulances?limit=30");
  const items = r.body.data;
  const mine = items.find((x) => String(x._id) === String(s.listing._id));
  const old = items.find((x) => String(x._id) === String(legacy._id));
  assert.equal(mine.bookable, true);
  assert.equal(mine.user, undefined, "owner id isn't public for verified services");
  assert.equal(old.bookable, false, "old listings stay listed, by phone");
  r = await h.call(null, "GET", "/forms/ambulances?limit=30&bookable=1");
  assert.ok(r.body.data.every((x) => x.bookable));

  // The old edit and delete routes can't change a verified service's listing.
  r = await h.call(s.user, "PUT", `/forms/update-ambulance/${s.listing._id}`, { name: "Changed" });
  assert.equal(r.body.code, "MANAGED_BY_ORGANIZATION");
  r = await h.call(s.user, "DELETE", `/forms/delete-ambulance/${s.listing._id}`);
  assert.equal(r.body.code, "MANAGED_BY_ORGANIZATION");

  // Requests to an old listing are refused with the phone-only message.
  const seeker = await h.makeUser();
  r = await ask(seeker, legacy);
  assert.equal(r.body.code, "NOT_BOOKABLE");
});

test("ambulance roles: dispatcher and driver only; blood bank features are not part of an ambulance service, and the other way round", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await h.approvedOrg(admin, AMB);
  const who = await h.makeUser();
  let r = await h.call(s.user, "POST", W(s.orgId, "/team/invitations"), { contact: who.email, role: "inventory_officer" });
  assert.equal(r.status, 403);
  const dispatcher = await join(s.user, s.orgId, "dispatcher");
  r = await h.call(s.user, "GET", W(s.orgId, "/inventory"));
  assert.equal(r.status, 404);
  r = await h.call(s.user, "GET", W(s.orgId, "/reservations"));
  assert.equal(r.status, 404);
  r = await h.call(dispatcher, "GET", W(s.orgId, "/dashboard"));
  assert.equal(r.status, 200);
  const perms = r.body.dashboard.you.permissions;
  assert.ok(perms.includes("dispatch.manage") && !perms.includes("inventory.view"));

  const bank = await h.approvedOrg(admin);
  r = await h.call(bank.user, "GET", W(bank.orgId, "/fleet/vehicles"));
  assert.equal(r.status, 404);
  r = await h.call(bank.user, "POST", W(bank.orgId, "/team/invitations"), { contact: who.email, role: "driver" });
  assert.equal(r.status, 403);
});

test("fleet: owner adds vehicles with checks; the platform confirms Rescue 1122 registration; edits that change it need a new check", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await h.approvedOrg(admin, AMB);
  const dispatcher = await join(s.user, s.orgId, "dispatcher");
  const driver = await join(s.user, s.orgId, "driver");

  let r = await h.call(s.user, "POST", W(s.orgId, "/fleet/vehicles"), vehicleBody(s.branch._id, { plate: "??", kind: "jet", registrationExpiry: h.day(-1) }));
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.plate && r.body.errors.kind && r.body.errors.registrationExpiry);
  r = await h.call(dispatcher, "POST", W(s.orgId, "/fleet/vehicles"), vehicleBody(s.branch._id));
  assert.equal(r.status, 403, "dispatchers don't add vehicles");
  const body = vehicleBody(s.branch._id, { plate: "lhr 7788" });
  r = await h.call(s.user, "POST", W(s.orgId, "/fleet/vehicles"), body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const veh = r.body.vehicle;
  assert.equal(veh.plate, "LHR 7788");
  assert.equal(veh.verification.status, "unverified");
  assert.equal(veh.dispatchBlock, "NOT_CHECKED");
  r = await h.call(s.user, "POST", W(s.orgId, "/fleet/vehicles"), { ...body, plate: "LHR-7788" });
  assert.equal(r.body.code, "PLATE_TAKEN", "the same plate typed differently");

  // Drivers and dispatchers see the fleet; only fleet.manage or dispatch can set status.
  r = await h.call(driver, "GET", W(s.orgId, "/fleet/vehicles"));
  assert.equal(r.status, 200);
  assert.equal(r.body.canManage, false);
  r = await h.call(driver, "POST", W(s.orgId, `/fleet/vehicles/${veh.id}/status`), { status: "available" });
  assert.equal(r.status, 403);
  r = await h.call(dispatcher, "POST", W(s.orgId, `/fleet/vehicles/${veh.id}/status`), { status: "on_trip" });
  assert.equal(r.status, 400, "on trip is set only by dispatch");
  r = await h.call(dispatcher, "POST", W(s.orgId, `/fleet/vehicles/${veh.id}/status`), { status: "available" });
  assert.equal(r.status, 200);

  // The platform check: method needed to confirm, reason needed to reject; both audited.
  r = await h.call(admin, "GET", "/admin/ambulance-oversight/vehicles");
  assert.ok(r.body.items.some((x) => x.id === veh.id));
  r = await h.call(admin, "POST", `/admin/ambulance-oversight/vehicles/${veh.id}/verify`, { result: "verified" });
  assert.equal(r.status, 400);
  r = await h.call(admin, "POST", `/admin/ambulance-oversight/vehicles/${veh.id}/verify`, { result: "rejected", note: "Number not on the Rescue 1122 list" });
  assert.equal(r.status, 200);
  assert.equal(r.body.vehicle.dispatchBlock, "REGISTRATION_REJECTED");
  assert.ok(h.notes.some((n) => n.title === "Ambulance registration not confirmed" && String(n.userId) === String(s.user._id)));
  assert.ok(h.audits.some((a) => /Rejected the Rescue 1122 registration of ambulance LHR 7788/.test(a.action)));
  r = await h.call(admin, "POST", `/admin/ambulance-oversight/vehicles/${veh.id}/verify`, { result: "verified", method: "pes_letter" });
  assert.equal(r.body.vehicle.dispatchBlock, "");

  // A new registration number sends it back for a check; a stale revision is refused.
  r = await h.call(s.user, "PUT", W(s.orgId, `/fleet/vehicles/${veh.id}`), { registrationNumber: "R1122/NEW-1", revision: 0 });
  assert.equal(r.body.code, "STALE");
  const fresh = (await h.call(s.user, "GET", W(s.orgId, "/fleet/vehicles"))).body.vehicles.find((x) => x.id === veh.id);
  r = await h.call(s.user, "PUT", W(s.orgId, `/fleet/vehicles/${veh.id}`), { registrationNumber: "R1122/NEW-1", revision: fresh.revision });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.vehicle.verification.status, "unverified");
  r = await h.call(s.user, "PUT", W(s.orgId, `/fleet/vehicles/${veh.id}`), { make: "Toyota", model: "Hiace" });
  assert.equal(r.body.vehicle.verification.status, "unverified");

  // Drivers: duty needs a licence the owner recorded after seeing the original.
  r = await h.call(driver, "POST", W(s.orgId, `/fleet/drivers/${driver._id}/duty`), { onDuty: true });
  assert.equal(r.body.code, "NO_LICENCE");
  r = await h.call(dispatcher, "PUT", W(s.orgId, `/fleet/drivers/${driver._id}/licence`), { licenceNumber: "LHR-1", licenceExpiry: h.day(100), seenOriginal: true });
  assert.equal(r.status, 403);
  r = await h.call(s.user, "PUT", W(s.orgId, `/fleet/drivers/${driver._id}/licence`), { licenceNumber: "LHR-998877", licenceExpiry: h.day(100) });
  assert.ok(r.body.errors.seenOriginal);
  r = await h.call(s.user, "PUT", W(s.orgId, `/fleet/drivers/${driver._id}/licence`), { licenceNumber: "LHR-998877", licenceExpiry: h.day(100), seenOriginal: true });
  assert.equal(r.status, 200);
  r = await h.call(driver, "POST", W(s.orgId, `/fleet/drivers/${driver._id}/duty`), { onDuty: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.driver.dispatchBlock, "");
  r = await h.call(dispatcher, "GET", W(s.orgId, "/fleet/drivers"));
  assert.equal(r.body.drivers[0].licence.number.startsWith("••••"), true, "only the owner and managers see licence numbers");

  // Removing a vehicle.
  r = await h.call(s.user, "POST", W(s.orgId, `/fleet/vehicles/${veh.id}/remove`), { reason: "Sold" });
  assert.equal(r.status, 200);
  r = await h.call(s.user, "GET", W(s.orgId, "/fleet/vehicles"));
  assert.equal(r.body.vehicles.length, 0);
});

test("emergency request to trip: atomic dispatch, driver steps, live position for the requester, then everything is freed", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await readyService(admin);
  const seeker = await h.makeUser({ name: "Sana Seeker" });

  let r = await ask(seeker, s.listing, { pickup: { address: "" }, condition: "?" });
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.pickup && r.body.errors.condition);
  h.notes.length = 0;
  r = await ask(seeker, s.listing);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.trip.id;
  assert.equal(r.body.trip.status, "requested");
  assert.ok(r.body.trip.expiresAt);
  const told = h.notes.filter((n) => n.title === "Ambulance needed").map((n) => String(n.userId)).sort();
  assert.deepEqual(told, [String(s.user._id), String(s.dispatcher._id)].sort(), "owner and dispatcher, not the driver");
  r = await ask(seeker, s.listing);
  assert.equal(r.body.code, "OPEN_REQUEST_EXISTS");

  // Drivers can't see the dispatch board; dispatchers see the phone to call back.
  r = await h.call(s.driver, "GET", T(s.orgId));
  assert.equal(r.status, 403);
  r = await h.call(s.dispatcher, "GET", T(s.orgId, id));
  assert.equal(r.status, 200);
  assert.equal(r.body.trip.contactPhone, "0300 1234567");
  assert.ok(r.body.options.vehicles.find((x) => x.id === s.vehicle.id && x.block === ""));
  assert.ok(r.body.options.drivers.find((x) => x.userId === String(s.driver._id) && x.block === ""));

  // A second request (another seeker) competes for the only vehicle.
  const other = await h.makeUser();
  const r2 = await ask(other, s.listing, { pickup: { address: "5 Mall Road, Lahore" } });
  const id2 = r2.body.trip.id;
  r = await h.call(s.dispatcher, "POST", T(s.orgId, id, "/assign"), { vehicleId: s.vehicle.id, driverUserId: String(s.driver._id) });
  assert.ok(r.body.errors.etaMinutes);
  const [a, b] = await Promise.all([
    h.call(s.dispatcher, "POST", T(s.orgId, id, "/assign"), { vehicleId: s.vehicle.id, driverUserId: String(s.driver._id), etaMinutes: 12 }),
    h.call(s.user, "POST", T(s.orgId, id2, "/assign"), { vehicleId: s.vehicle.id, driverUserId: String(s.driver._id), etaMinutes: 8 }),
  ]);
  const ok = [a, b].filter((x) => x.status === 200);
  assert.equal(ok.length, 1, `exactly one dispatch wins: ${a.status} ${b.status}`);
  const lost = [a, b].find((x) => x.status !== 200);
  assert.ok(["VEHICLE_NOT_READY", "DRIVER_NOT_READY"].includes(lost.body.code));
  const winner = a.status === 200 ? id : id2;
  const loser = winner === id ? id2 : id;
  const winnerSeeker = winner === id ? seeker : other;
  const veh = await h.M.Vehicle.findById(s.vehicle.id).lean();
  assert.equal(veh.status, "on_trip");
  assert.equal(String(veh.currentTripId), winner);
  r = await h.call(s.dispatcher, "POST", T(s.orgId, loser, "/decline"), { reason: "no_vehicle" });
  assert.equal(r.status, 200);

  // The requester sees the vehicle and the driver's first name, and no position yet.
  r = await h.call(winnerSeeker, "GET", `/organizations/ambulance-trips/${winner}`);
  assert.equal(r.body.trip.status, "assigned");
  assert.equal(r.body.trip.vehicle.plate, veh.plateDisplay);
  assert.equal(r.body.trip.driverName, "driver");
  assert.ok(r.body.trip.station.phone);
  assert.equal(r.body.trip.track, null);
  r = await h.call(s.user, "GET", `/organizations/ambulance-trips/${winner}`);
  assert.equal(r.status, 404, "only the requester reads it here");

  // Driver steps; only the assigned driver shares the position, only while on the way.
  r = await h.call(s.driver, "POST", T(s.orgId, winner, "/location"), { lat: 31.51, lng: 74.31 });
  assert.equal(r.body.code, "NOT_TRACKING");
  r = await h.call(s.driver, "POST", T(s.orgId, winner, "/advance"), { status: "completed" });
  assert.equal(r.body.code, "STALE", "steps can't be skipped");
  r = await h.call(s.driver, "POST", T(s.orgId, winner, "/advance"), { status: "en_route" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(s.dispatcher, "POST", T(s.orgId, winner, "/location"), { lat: 31.51, lng: 74.31 });
  assert.equal(r.status, 403);
  r = await h.call(s.driver, "POST", T(s.orgId, winner, "/location"), { lat: 31.51, lng: 74.31 });
  assert.equal(r.status, 200);
  r = await h.call(winnerSeeker, "GET", `/organizations/ambulance-trips/${winner}`);
  assert.deepEqual([r.body.trip.track.lat, r.body.trip.track.lng], [31.51, 74.31]);
  r = await h.call(s.driver, "GET", T(s.orgId, "driver", ""));
  assert.equal(r.body.current.id, winner);
  r = await h.call(s.driver, "POST", T(s.orgId, winner, "/advance"), { status: "at_pickup" });
  assert.ok(h.notes.some((n) => n.title === "Ambulance has arrived" && String(n.userId) === String(winnerSeeker._id)));
  r = await h.call(s.driver, "POST", T(s.orgId, winner, "/advance"), { status: "transporting" });
  r = await h.call(winnerSeeker, "POST", `/organizations/ambulance-trips/${winner}/cancel`, {});
  assert.equal(r.body.code, "IN_PROGRESS", "no cancelling with the patient on board");

  // The driver can't go off duty or be removed mid-trip.
  r = await h.call(s.driver, "POST", W(s.orgId, `/fleet/drivers/${s.driver._id}/duty`), { onDuty: false });
  assert.equal(r.body.code, "ON_TRIP");
  const dm = await h.M.Membership.findOne({ organizationId: s.org._id, userId: s.driver._id }).lean();
  r = await h.call(s.user, "DELETE", W(s.orgId, `/team/members/${dm._id}`));
  assert.equal(r.body.code, "ON_TRIP");

  r = await h.call(s.driver, "POST", T(s.orgId, winner, "/advance"), { status: "completed" });
  assert.equal(r.status, 200);
  const done = await h.M.Trip.findById(winner).lean();
  assert.equal(done.status, "completed");
  assert.equal(done.track.lat, null, "position removed when the trip ends");
  assert.equal(done.open, false);
  assert.equal((await h.M.Vehicle.findById(s.vehicle.id).lean()).status, "available");
  assert.equal((await h.M.Membership.findById(dm._id).lean()).driver.currentTripId, null);
  r = await h.call(winnerSeeker, "GET", "/organizations/ambulance-trips");
  assert.equal(r.body.trips[0].status, "completed");
  assert.equal(r.body.trips[0].track, null);

  // Activity feed has the trip.
  const types = (await h.M.Activity.find({ organizationId: s.org._id }).lean()).map((x) => x.type);
  for (const ty of ["trip_requested", "trip_assigned", "trip_en_route", "trip_completed", "vehicle_added", "vehicle_verified"]) assert.ok(types.includes(ty), ty);
});

test("unanswered requests expire, the requester cancels and frees the vehicle, staff cancel with a reason", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await readyService(admin);
  const seeker = await h.makeUser();

  let r = await ask(seeker, s.listing);
  const id = r.body.trip.id;
  await h.M.Trip.collection.updateOne({ _id: new (require("mongoose").Types.ObjectId)(id) }, { $set: { createdAt: new Date(Date.now() - 11 * 60000) } });
  h.notes.length = 0;
  r = await h.call(s.dispatcher, "GET", T(s.orgId));
  assert.equal(r.body.items.length, 0, "expired on read");
  assert.ok(h.notes.some((n) => n.title === "No answer from the ambulance service" && String(n.userId) === String(seeker._id)));
  r = await h.call(s.dispatcher, "POST", T(s.orgId, id, "/assign"), { vehicleId: s.vehicle.id, driverUserId: String(s.driver._id), etaMinutes: 5 });
  assert.equal(r.body.code, "STALE");

  // A new request is possible once the old one closed; the requester cancels on the way.
  r = await ask(seeker, s.listing);
  assert.equal(r.status, 201);
  const id2 = r.body.trip.id;
  r = await h.call(s.dispatcher, "POST", T(s.orgId, id2, "/assign"), { vehicleId: s.vehicle.id, driverUserId: String(s.driver._id), etaMinutes: 5 });
  assert.equal(r.status, 200);
  await h.call(s.driver, "POST", T(s.orgId, id2, "/advance"), { status: "en_route" });
  h.notes.length = 0;
  r = await h.call(seeker, "POST", `/organizations/ambulance-trips/${id2}/cancel`, { reason: "found_other" });
  assert.equal(r.status, 200);
  assert.equal(r.body.trip.status, "cancelled");
  assert.ok(h.notes.some((n) => n.title === "Trip cancelled" && String(n.userId) === String(s.driver._id)));
  assert.equal((await h.M.Vehicle.findById(s.vehicle.id).lean()).status, "available");

  // Staff cancel needs a reason; a requested trip is declined instead.
  r = await ask(seeker, s.listing);
  const id3 = r.body.trip.id;
  r = await h.call(s.dispatcher, "POST", T(s.orgId, id3, "/cancel"), { note: "Crew unwell" });
  assert.match(r.body.message, /Decline/);
  r = await h.call(s.dispatcher, "POST", T(s.orgId, id3, "/assign"), { vehicleId: s.vehicle.id, driverUserId: String(s.driver._id), etaMinutes: 5 });
  r = await h.call(s.dispatcher, "POST", T(s.orgId, id3, "/cancel"), {});
  assert.equal(r.status, 400);
  r = await h.call(s.dispatcher, "POST", T(s.orgId, id3, "/cancel"), { note: "Vehicle broke down" });
  assert.equal(r.status, 200);
  assert.equal((await h.M.Vehicle.findById(s.vehicle.id).lean()).status, "available");
  r = await h.call(seeker, "GET", `/organizations/ambulance-trips/${id3}`);
  assert.equal(r.body.trip.staffNote, "Vehicle broke down");

  // Declining "other" needs a note.
  r = await ask(seeker, s.listing);
  r = await h.call(s.dispatcher, "POST", T(s.orgId, r.body.trip.id, "/decline"), { reason: "other" });
  assert.equal(r.status, 400);
});

test("suspension: waiting requests close, a trip under way can still be finished, nothing new is dispatched; oversight hides private data", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await readyService(admin);
  const seeker = await h.makeUser();
  const seeker2 = await h.makeUser();
  let r = await ask(seeker, s.listing);
  const going = r.body.trip.id;
  await h.call(s.dispatcher, "POST", T(s.orgId, going, "/assign"), { vehicleId: s.vehicle.id, driverUserId: String(s.driver._id), etaMinutes: 5 });
  await h.call(s.driver, "POST", T(s.orgId, going, "/advance"), { status: "en_route" });
  r = await ask(seeker2, s.listing);
  const waiting = r.body.trip.id;

  // Oversight before suspension: list, detail, trips, all without phones or addresses.
  r = await h.call(admin, "GET", "/admin/ambulance-oversight");
  assert.equal(r.status, 200);
  const row = r.body.items.find((x) => x.id === s.orgId);
  assert.equal(row.vehicles, 1);
  assert.equal(row.trips.open, 2);
  r = await h.call(admin, "GET", `/admin/ambulance-oversight/${s.orgId}`);
  assert.equal(r.status, 200);
  const text = JSON.stringify(r.body);
  assert.ok(!text.includes("0300 1234567") && !text.includes("Canal Road"), "no requester phone or address");
  assert.ok(!text.includes("LHR-123456"), "no driving licence numbers");
  assert.ok(h.audits.some((a) => /Opened the oversight page of the ambulance service/.test(a.action)));
  r = await h.call(admin, "GET", `/admin/ambulance-oversight/trips?orgId=${s.orgId}`);
  assert.equal(r.body.items.length, 2);
  assert.ok(!JSON.stringify(r.body).includes("Canal Road"));
  const desk = await h.makeAdmin("support_agent").catch(() => null);
  if (desk) {
    r = await h.call(desk, "GET", "/admin/ambulance-oversight");
    assert.equal(r.status, 403);
  }

  r = await h.call(admin, "POST", h.A(s.app.id, "/suspend"), { reason: "Complaints about response times" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await h.M.Trip.findById(waiting).lean()).status, "cancelled");
  assert.ok(h.notes.some((n) => n.title === "Ambulance request closed" && String(n.userId) === String(seeker2._id)));
  r = await ask(await h.makeUser(), s.listing);
  assert.equal(r.status, 409, "suspended services take no requests");
  r = await h.call(s.driver, "POST", T(s.orgId, going, "/location"), { lat: 31.6, lng: 74.4 });
  assert.equal(r.status, 200, "the driver keeps sharing on a trip under way");
  for (const st of ["at_pickup", "transporting", "completed"]) {
    r = await h.call(s.driver, "POST", T(s.orgId, going, "/advance"), { status: st });
    assert.equal(r.status, 200, `${st}: ${JSON.stringify(r.body)}`);
  }
  r = await h.call(s.dispatcher, "GET", T(s.orgId));
  assert.equal(r.status, 200, "dispatchers can still look");
});

test("closing a station ends its open requests; the dashboard shows fleet and request alerts", async (t) => {
  if (h.skip(t)) return;
  const admin = await h.makeAdmin();
  const s = await readyService(admin);
  const b2 = await h.M.Branch.create({
    organizationId: s.org._id, status: "active", isMain: false, name: "Gulberg station", phone: s.branch.phone,
    address: { ...s.branch.address, fullAddress: "99 Main Boulevard", key: "" }, location: s.branch.location,
    open24h: true, licence: { ...s.branch.licence, number: `${s.branch.licence.number}-G`, key: `${s.branch.licence.key}g` }, dedupeActive: false,
  });
  await require("../services/organizations/listing").syncOrganization(s.org._id);
  const l2 = await h.M.Ambulance.findOne({ branchId: b2._id }).lean();
  assert.ok(l2 && l2.isVerified, "second station listed");
  const seeker = await h.makeUser();
  let r = await ask(seeker, l2);
  assert.equal(r.status, 201, JSON.stringify(r.body));

  r = await h.call(s.user, "GET", W(s.orgId, "/dashboard"));
  const d = r.body.dashboard;
  assert.equal(d.trips.waiting, 1);
  assert.equal(d.fleet.vehicles, 1);
  assert.ok(d.alerts.some((a) => a.code === "TRIPS_WAITING"));
  assert.equal(d.reservations, null);

  r = await h.call(s.user, "POST", W(s.orgId, `/branches/${b2._id}/close`), { reason: "Station moved" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await h.call(seeker, "GET", "/organizations/ambulance-trips");
  assert.equal(r.body.trips[0].status, "cancelled");
  assert.equal(r.body.trips[0].cancelledBy, "system");

  // An expiring vehicle registration shows up for the owner.
  await h.M.Vehicle.updateOne({ _id: s.vehicle.id }, { $set: { "registration.expiryDate": h.day(10) } });
  r = await h.call(s.user, "GET", W(s.orgId, "/dashboard"));
  assert.ok(r.body.dashboard.alerts.some((a) => a.code === "VEHICLE_REGISTRATION_EXPIRING"));
});
