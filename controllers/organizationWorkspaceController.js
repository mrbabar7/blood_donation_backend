// HTTP layer for the Other Services workspace of verified organizations (F2 onwards):
// the organizations a person belongs to, licence renewals and ownership transfers.
// Authorization is checked in the services (services/organizations/members.js).
const requests = require("../services/organizations/requests");
const members = require("../services/organizations/members");
const dashboard = require("../services/organizations/dashboard");
const team = require("../services/organizations/team");
const branches = require("../services/organizations/branches");
const { withUrl } = require("../services/organizations/documentAccess");
const { sendError } = require("./organizationController");

const handle = (fn, status = 200) => async (req, res) => {
  try {
    res.status(status).json({ success: true, ...(await fn(req)) });
  } catch (err) {
    sendError(res, err);
  }
};
const body = (req) => req.body || {};

exports.listMine = handle(async (req) => {
  const list = await members.membershipsOf(req.user._id);
  const Branch = require("../models/organizationBranchModel");
  const mains = await Branch.find({ organizationId: { $in: list.map(({ org }) => org._id) }, isMain: true })
    .select("organizationId name licence.number licence.expiryDate")
    .lean();
  const standings = await require("../services/organizations/standing").standingsOf(list.map(({ org }) => org));
  const mainOf = (orgId) => mains.find((b) => String(b.organizationId) === String(orgId));
  return {
    organizations: list.map(({ membership, org }) => ({
      mainBranch: mainOf(org._id)
        ? { id: String(mainOf(org._id)._id), name: mainOf(org._id).name, licence: { number: mainOf(org._id).licence.number, expiryDate: mainOf(org._id).licence.expiryDate } }
        : null,
      id: String(org._id),
      type: org.type,
      name: org.tradingName || org.legalName,
      legalName: org.legalName,
      status: org.status,
      standing: standings.get(String(org._id)),
      suspension: org.status === "suspended" ? { reason: org.suspension.reason, code: org.suspension.code, at: org.suspension.at } : null,
      role: membership.role,
      branchIds: (membership.branchIds || []).map(String),
      // The role and permissions at each branch, when they differ.
      branchRoles: (membership.branchRoles || []).map((r) => ({ branchId: String(r.branchId), role: r.role, permissions: members.permissionsOf(r.role, org.type) })),
      permissions: members.permissionsOf(membership.role, org.type),
    })),
  };
});

// What a blood bank branch offers (new Blood Bank).
const profile = require("../services/bloodBank/profile");
exports.bloodProfile = handle((req) => profile.get(req.user, req.params.orgId, req.params.branchId));
exports.updateBloodProfile = handle((req) => profile.update(req.user, req.params.orgId, req.params.branchId, body(req)));

exports.listRequests = handle(async (req) => ({ requests: await requests.listForOrganization(req.user, req.params.orgId) }));
exports.startRenewal = handle(async (req) => ({ request: await requests.startLicenceRenewal(req.user, req.params.orgId, body(req)) }), 201);
exports.startTransfer = handle(async (req) => ({ request: await requests.startOwnershipTransfer(req.user, req.params.orgId, body(req)) }), 201);
exports.incoming = handle(async (req) => ({ requests: await requests.incomingForUser(req.user) }));
exports.getRequest = handle(async (req) => ({ request: await requests.getForUser(req.user, req.params.id) }));
exports.updateRequest = handle(async (req) => ({ request: await requests.updateRequest(req.user, req.params.id, body(req)) }));
exports.uploadFile = handle(async (req) => ({ request: await requests.uploadFile(req.user, req.params.id, req.params.kind, req.file) }));
exports.fileLink = handle(async (req) => ({ link: withUrl(await requests.fileLinkForUser(req.user, req.params.id, req.params.fileId), req) }));
exports.submit = handle(async (req) => ({ request: await requests.submitRequest(req.user, req.params.id, body(req)) }));
exports.cancel = handle(async (req) => ({ request: await requests.cancel(req.user, req.params.id) }));
exports.accept = handle(async (req) => ({ request: await requests.acceptOwnershipTransfer(req.user, req.params.id, body(req)) }));
exports.decline = handle(async (req) => ({ request: await requests.declineOwnershipTransfer(req.user, req.params.id) }));

exports.dashboard = handle(async (req) => ({ dashboard: await dashboard.overview(req.user, req.params.orgId, { branchId: req.query.branchId || null }) }));
exports.activity = handle(async (req) => dashboard.activityFeed(req.user, req.params.orgId, { before: req.query.before, limit: req.query.limit }));

exports.team = handle(async (req) => team.list(req.user, req.params.orgId));
exports.invite = handle(async (req) => ({ invitation: await team.invite(req.user, req.params.orgId, body(req)) }), 201);
exports.cancelInvitation = handle(async (req) => ({ invitation: await team.cancelInvitation(req.user, req.params.orgId, req.params.invitationId) }));
exports.updateMember = handle(async (req) => ({ member: await team.update(req.user, req.params.orgId, req.params.membershipId, body(req)) }));
exports.removeMember = handle(async (req) => team.remove(req.user, req.params.orgId, req.params.membershipId));
exports.leave = handle(async (req) => team.leave(req.user, req.params.orgId));
exports.myInvitations = handle(async (req) => ({ invitations: await team.mine(req.user) }));
exports.acceptInvitation = handle(async (req) => team.accept(req.user, req.params.id));
exports.declineInvitation = handle(async (req) => team.decline(req.user, req.params.id));
exports.startNewBranch = handle(async (req) => ({ request: await requests.startNewBranch(req.user, req.params.orgId, body(req)) }), 201);
exports.branches = handle(async (req) => branches.list(req.user, req.params.orgId));
exports.updateBranch = handle(async (req) => ({ branch: await branches.update(req.user, req.params.orgId, req.params.branchId, body(req)) }));
exports.pauseBranch = handle(async (req) => branches.setPause(req.user, req.params.orgId, req.params.branchId, true, body(req)));
exports.resumeBranch = handle(async (req) => branches.setPause(req.user, req.params.orgId, req.params.branchId, false));
exports.closeBranch = handle(async (req) => branches.close(req.user, req.params.orgId, req.params.branchId, body(req)));

// Blood inventory (F6).
const inventory = require("../services/organizations/inventory");
const q = (req) => req.query || {};
exports.inventory = handle(async (req) => inventory.summary(req.user, req.params.orgId, { branchId: q(req).branchId || null }));
exports.inventoryLots = handle(async (req) =>
  inventory.lots(req.user, req.params.orgId, {
    branchId: q(req).branchId || null,
    bloodGroup: q(req).bloodGroup,
    component: q(req).component,
    status: q(req).status || "available",
    page: q(req).page,
  }),
);
exports.inventoryMovements = handle(async (req) =>
  inventory.movements(req.user, req.params.orgId, { branchId: q(req).branchId || null, before: q(req).before, limit: q(req).limit }),
);
exports.receiveLot = handle(async (req) => ({ lot: await inventory.receive(req.user, req.params.orgId, body(req)) }), 201);
exports.issueLot = handle(async (req) => ({ lot: await inventory.issue(req.user, req.params.orgId, req.params.lotId, body(req)) }));
exports.discardLot = handle(async (req) => ({ lot: await inventory.discard(req.user, req.params.orgId, req.params.lotId, body(req)) }));
exports.countLot = handle(async (req) => ({ lot: await inventory.count(req.user, req.params.orgId, req.params.lotId, body(req)) }));
exports.transferLot = handle(async (req) => inventory.transfer(req.user, req.params.orgId, req.params.lotId, body(req)));
exports.setLevels = handle(async (req) => inventory.setLevels(req.user, req.params.orgId, body(req)));

// Blood reservations (F8).
const reservations = require("../services/organizations/reservations");
exports.reservations = handle(async (req) =>
  reservations.list(req.user, req.params.orgId, { branchId: q(req).branchId || null, status: q(req).status || "open", before: q(req).before, limit: q(req).limit }),
);
exports.reservation = handle(async (req) => reservations.get(req.user, req.params.orgId, req.params.id));
exports.confirmReservation = handle(async (req) => reservations.confirm(req.user, req.params.orgId, req.params.id, body(req)));
exports.declineReservation = handle(async (req) => reservations.decline(req.user, req.params.orgId, req.params.id, body(req)));
exports.fulfilReservation = handle(async (req) => reservations.fulfil(req.user, req.params.orgId, req.params.id, body(req)));
exports.noShowReservation = handle(async (req) => reservations.noShow(req.user, req.params.orgId, req.params.id, body(req)));

// Ambulance services: fleet and drivers.
const fleet = require("../services/organizations/fleet");
exports.vehicles = handle(async (req) => fleet.listVehicles(req.user, req.params.orgId, { branchId: q(req).branchId || null }));
exports.addVehicle = handle(async (req) => ({ vehicle: await fleet.addVehicle(req.user, req.params.orgId, body(req)) }), 201);
exports.updateVehicle = handle(async (req) => ({ vehicle: await fleet.updateVehicle(req.user, req.params.orgId, req.params.vehicleId, body(req)) }));
exports.setVehicleStatus = handle(async (req) => ({ vehicle: await fleet.setVehicleStatus(req.user, req.params.orgId, req.params.vehicleId, body(req)) }));
exports.retireVehicle = handle(async (req) => fleet.retireVehicle(req.user, req.params.orgId, req.params.vehicleId, body(req)));
exports.drivers = handle(async (req) => fleet.listDrivers(req.user, req.params.orgId));
exports.setDriverLicence = handle(async (req) => ({ driver: await fleet.setDriverLicence(req.user, req.params.orgId, req.params.userId, body(req)) }));
exports.setDriverDuty = handle(async (req) => ({ driver: await fleet.setDuty(req.user, req.params.orgId, req.params.userId, body(req)) }));

// Ambulance services: emergency requests, dispatch and trips.
const trips = require("../services/organizations/trips");
exports.trips = handle(async (req) => trips.list(req.user, req.params.orgId, { branchId: q(req).branchId || null, status: q(req).status || "open", before: q(req).before, limit: q(req).limit }));
exports.trip = handle(async (req) => trips.get(req.user, req.params.orgId, req.params.id));
exports.assignTrip = handle(async (req) => trips.assign(req.user, req.params.orgId, req.params.id, body(req)));
exports.declineTrip = handle(async (req) => trips.decline(req.user, req.params.orgId, req.params.id, body(req)));
exports.cancelTrip = handle(async (req) => trips.cancelByStaff(req.user, req.params.orgId, req.params.id, body(req)));
exports.advanceTrip = handle(async (req) => trips.advance(req.user, req.params.orgId, req.params.id, body(req)));
exports.tripLocation = handle(async (req) => trips.location(req.user, req.params.orgId, req.params.id, body(req)));
exports.driverTrips = handle(async (req) => trips.driverTrips(req.user, req.params.orgId));
// The requester's side.
exports.requestAmbulance = handle(async (req) => ({ trip: await trips.create(req.user, body(req)) }), 201);
exports.myAmbulanceTrips = handle(async (req) => ({ trips: await trips.mine(req.user) }));
exports.myAmbulanceTrip = handle(async (req) => ({ trip: await trips.getForRequester(req.user, req.params.id) }));
exports.cancelMyAmbulanceTrip = handle(async (req) => ({ trip: await trips.cancelByRequester(req.user, req.params.id, body(req)) }));

// Hospitals: departments, services, availability and beds.
const hospitalCare = require("../services/organizations/hospitalCare");
exports.care = handle(async (req) => hospitalCare.overview(req.user, req.params.orgId, { branchId: q(req).branchId || null }));
exports.addDepartment = handle(async (req) => ({ department: await hospitalCare.addDepartment(req.user, req.params.orgId, body(req)) }), 201);
exports.updateDepartment = handle(async (req) => ({ department: await hospitalCare.updateDepartment(req.user, req.params.orgId, req.params.deptId, body(req)) }));
exports.removeDepartment = handle(async (req) => hospitalCare.removeDepartment(req.user, req.params.orgId, req.params.deptId, body(req)));
exports.addService = handle(async (req) => ({ department: await hospitalCare.addService(req.user, req.params.orgId, req.params.deptId, body(req)) }), 201);
exports.updateService = handle(async (req) => ({ department: await hospitalCare.updateService(req.user, req.params.orgId, req.params.deptId, req.params.serviceId, body(req)) }));
exports.removeService = handle(async (req) => ({ department: await hospitalCare.removeService(req.user, req.params.orgId, req.params.deptId, req.params.serviceId, body(req)) }));
exports.setServiceAvailability = handle(async (req) => ({ department: await hospitalCare.setServiceAvailability(req.user, req.params.orgId, req.params.deptId, req.params.serviceId, body(req)) }));
exports.setBeds = handle(async (req) => ({ beds: await hospitalCare.setBeds(req.user, req.params.orgId, req.params.branchId, body(req)) }));

// Hospitals: patient requests.
const careRequests = require("../services/organizations/careRequests");
exports.careRequests = handle(async (req) => careRequests.list(req.user, req.params.orgId, { branchId: q(req).branchId || null, status: q(req).status || "open", before: q(req).before, limit: q(req).limit }));
exports.careRequest = handle(async (req) => ({ request: await careRequests.get(req.user, req.params.orgId, req.params.id) }));
exports.acceptCareRequest = handle(async (req) => ({ request: await careRequests.accept(req.user, req.params.orgId, req.params.id, body(req)) }));
exports.declineCareRequest = handle(async (req) => ({ request: await careRequests.decline(req.user, req.params.orgId, req.params.id, body(req)) }));
exports.completeCareRequest = handle(async (req) => ({ request: await careRequests.complete(req.user, req.params.orgId, req.params.id, body(req)) }));
exports.noShowCareRequest = handle(async (req) => ({ request: await careRequests.noShow(req.user, req.params.orgId, req.params.id, body(req)) }));
exports.cancelCareRequest = handle(async (req) => ({ request: await careRequests.cancelByStaff(req.user, req.params.orgId, req.params.id, body(req)) }));
// Asking a verified hospital (any signed-in donor or seeker).
exports.requestCare = handle(async (req) => ({ request: await careRequests.create(req.user, body(req)) }), 201);
exports.myCareRequests = handle(async (req) => ({ requests: await careRequests.mine(req.user) }));
exports.myCareRequest = handle(async (req) => ({ request: await careRequests.getForRequester(req.user, req.params.id) }));
exports.cancelMyCareRequest = handle(async (req) => ({ request: await careRequests.cancelByRequester(req.user, req.params.id, body(req)) }));
// Public: what a hospital offers now, and the catalogue.
exports.hospitalCarePublic = handle(async (req) => hospitalCare.publicCare(req.params.listingId));
exports.hospitalCatalogue = handle(async () => ({ catalogue: require("../services/organizations/hospitalCatalogue").publicCatalogue() }));
