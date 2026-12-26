// Organization registration (feature F1: Blood Bank registration application).
// Every route needs a signed-in person and acts only on that person's own applications.
const express = require("express");
const multer = require("multer");
const { protect } = require("../middlewares/authMiddleware");
const { rateLimit } = require("../middlewares/rateLimitMiddleware");
const c = require("../controllers/organizationController");
const { MAX_DOCUMENT_BYTES, DocumentError } = require("../services/organizations/documentStorage");

const router = express.Router();

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1 } });
const singleFile = (req, res, next) =>
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") return c.sendError(res, new DocumentError("Files can be up to 10 MB.", 413, "FILE_TOO_LARGE"));
    return c.sendError(res, new DocumentError("Please upload one file.", 400, "BAD_UPLOAD"));
  });

const perUser = (name, max, windowMs) =>
  rateLimit({ name, max, windowMs, keyFn: (req) => req.user && String(req.user._id || req.user.id) });

router.get("/config", c.getConfig);

// Private document viewer: the token itself is the credential (short-lived, bound to the
// first device that opens it). See services/organizations/documentAccess.js.
router.get(
  "/document-view/:token",
  rateLimit({ name: "org:docview", max: 60, windowMs: 10 * 60 * 1000, keyFn: (req) => req.ip }),
  c.viewDocument,
);

router.get("/applications", protect, c.listApplications);
router.post("/applications", protect, perUser("org:create", 10, 60 * 60 * 1000), c.createApplication);
router.get("/applications/:id", protect, c.getApplication);
router.put("/applications/:id/sections/:section", protect, perUser("org:save", 120, 10 * 60 * 1000), c.saveSection);
router.put("/applications/:id/documents/:kind", protect, perUser("org:upload", 30, 10 * 60 * 1000), singleFile, c.uploadDocument);
router.delete("/applications/:id/documents/:documentId", protect, c.removeDocument);
router.get("/applications/:id/documents/:documentId/link", protect, perUser("org:link", 60, 10 * 60 * 1000), c.documentLink);
router.post("/applications/:id/submit", protect, perUser("org:submit", 10, 60 * 60 * 1000), c.submit);
router.post("/applications/:id/withdraw", protect, c.withdraw);
router.delete("/applications/:id", protect, c.discard);

// Workspace of verified organizations (F2 onwards). Membership and role are checked in
// services/organizations/members.js for every call.
const w = require("../controllers/organizationWorkspaceController");
router.get("/workspace", protect, w.listMine);
router.get("/workspace/:orgId/dashboard", protect, w.dashboard);
router.get("/workspace/:orgId/activity", protect, w.activity);
router.get("/workspace/:orgId/requests", protect, w.listRequests);
router.get("/workspace/:orgId/branches", protect, w.branches);
router.put("/workspace/:orgId/branches/:branchId", protect, perUser("org:save", 120, 10 * 60 * 1000), w.updateBranch);
router.post("/workspace/:orgId/branches/:branchId/close", protect, w.closeBranch);
router.post("/workspace/:orgId/branches/:branchId/pause", protect, perUser("org:pause", 30, 60 * 60 * 1000), w.pauseBranch);
router.post("/workspace/:orgId/branches/:branchId/resume", protect, perUser("org:pause", 30, 60 * 60 * 1000), w.resumeBranch);
router.post("/workspace/:orgId/requests/new-branch", protect, perUser("org:request", 20, 60 * 60 * 1000), w.startNewBranch);
// The Blood Bank stock and requests, bag by bag. The inventory and reservation routes below
// it go when the app's new pages replace theirs.
const { guard: bloodBankReady } = require("../services/bloodBank/setup");
router.get("/workspace/:orgId/branches/:branchId/blood-profile", protect, bloodBankReady, w.bloodProfile);
router.put("/workspace/:orgId/branches/:branchId/blood-profile", protect, bloodBankReady, perUser("org:save", 120, 10 * 60 * 1000), w.updateBloodProfile);
router.use("/workspace/:orgId/blood-stock", require("./bloodStockRouter"));
router.use("/workspace/:orgId/blood-requests", require("./bloodRequestStaffRouter"));
const inv = perUser("org:inventory", 300, 10 * 60 * 1000);
router.get("/workspace/:orgId/inventory", protect, w.inventory);
router.get("/workspace/:orgId/inventory/lots", protect, w.inventoryLots);
router.get("/workspace/:orgId/inventory/movements", protect, w.inventoryMovements);
router.post("/workspace/:orgId/inventory/lots", protect, inv, w.receiveLot);
router.post("/workspace/:orgId/inventory/lots/:lotId/issue", protect, inv, w.issueLot);
router.post("/workspace/:orgId/inventory/lots/:lotId/discard", protect, inv, w.discardLot);
router.post("/workspace/:orgId/inventory/lots/:lotId/count", protect, inv, w.countLot);
router.post("/workspace/:orgId/inventory/lots/:lotId/transfer", protect, inv, w.transferLot);
router.put("/workspace/:orgId/inventory/levels", protect, inv, w.setLevels);
router.get("/workspace/:orgId/reservations", protect, w.reservations);
router.get("/workspace/:orgId/reservations/:id", protect, w.reservation);
router.post("/workspace/:orgId/reservations/:id/confirm", protect, inv, w.confirmReservation);
router.post("/workspace/:orgId/reservations/:id/decline", protect, inv, w.declineReservation);
router.post("/workspace/:orgId/reservations/:id/fulfil", protect, inv, w.fulfilReservation);
router.post("/workspace/:orgId/reservations/:id/no-show", protect, inv, w.noShowReservation);

// Ambulance services: fleet and drivers, dispatch, and the driver's trips.
const fl = perUser("org:fleet", 200, 10 * 60 * 1000);
const dsp = perUser("org:dispatch", 300, 10 * 60 * 1000);
router.get("/workspace/:orgId/fleet/vehicles", protect, w.vehicles);
router.post("/workspace/:orgId/fleet/vehicles", protect, fl, w.addVehicle);
router.put("/workspace/:orgId/fleet/vehicles/:vehicleId", protect, fl, w.updateVehicle);
router.post("/workspace/:orgId/fleet/vehicles/:vehicleId/status", protect, fl, w.setVehicleStatus);
router.post("/workspace/:orgId/fleet/vehicles/:vehicleId/remove", protect, fl, w.retireVehicle);
router.get("/workspace/:orgId/fleet/drivers", protect, w.drivers);
router.put("/workspace/:orgId/fleet/drivers/:userId/licence", protect, fl, w.setDriverLicence);
router.post("/workspace/:orgId/fleet/drivers/:userId/duty", protect, fl, w.setDriverDuty);
router.get("/workspace/:orgId/trips", protect, w.trips);
router.get("/workspace/:orgId/trips/driver", protect, w.driverTrips);
router.get("/workspace/:orgId/trips/:id", protect, w.trip);
router.post("/workspace/:orgId/trips/:id/assign", protect, dsp, w.assignTrip);
router.post("/workspace/:orgId/trips/:id/decline", protect, dsp, w.declineTrip);
router.post("/workspace/:orgId/trips/:id/cancel", protect, dsp, w.cancelTrip);
router.post("/workspace/:orgId/trips/:id/advance", protect, dsp, w.advanceTrip);
// About one position every 5 seconds over a long trip.
router.post("/workspace/:orgId/trips/:id/location", protect, perUser("org:track", 1500, 60 * 60 * 1000), w.tripLocation);

// Asking a verified ambulance service for an ambulance (any signed-in donor or seeker).
router.post("/ambulance-trips", protect, perUser("amb:request", 10, 60 * 60 * 1000), w.requestAmbulance);
router.get("/ambulance-trips", protect, w.myAmbulanceTrips);
router.get("/ambulance-trips/:id", protect, w.myAmbulanceTrip);
router.post("/ambulance-trips/:id/cancel", protect, w.cancelMyAmbulanceTrip);

// Hospitals: departments, services, availability, beds and patient requests.
const hc = perUser("org:care", 300, 10 * 60 * 1000);
router.get("/workspace/:orgId/care", protect, w.care);
router.post("/workspace/:orgId/care/departments", protect, hc, w.addDepartment);
router.put("/workspace/:orgId/care/departments/:deptId", protect, hc, w.updateDepartment);
router.post("/workspace/:orgId/care/departments/:deptId/remove", protect, hc, w.removeDepartment);
router.post("/workspace/:orgId/care/departments/:deptId/services", protect, hc, w.addService);
router.put("/workspace/:orgId/care/departments/:deptId/services/:serviceId", protect, hc, w.updateService);
router.post("/workspace/:orgId/care/departments/:deptId/services/:serviceId/remove", protect, hc, w.removeService);
router.post("/workspace/:orgId/care/departments/:deptId/services/:serviceId/availability", protect, hc, w.setServiceAvailability);
router.put("/workspace/:orgId/care/beds/:branchId", protect, hc, w.setBeds);
router.get("/workspace/:orgId/care-requests", protect, w.careRequests);
router.get("/workspace/:orgId/care-requests/:id", protect, w.careRequest);
router.post("/workspace/:orgId/care-requests/:id/accept", protect, hc, w.acceptCareRequest);
router.post("/workspace/:orgId/care-requests/:id/decline", protect, hc, w.declineCareRequest);
router.post("/workspace/:orgId/care-requests/:id/complete", protect, hc, w.completeCareRequest);
router.post("/workspace/:orgId/care-requests/:id/no-show", protect, hc, w.noShowCareRequest);
router.post("/workspace/:orgId/care-requests/:id/cancel", protect, hc, w.cancelCareRequest);
router.post("/hospital-requests", protect, perUser("care:request", 20, 60 * 60 * 1000), w.requestCare);
router.get("/hospital-requests", protect, w.myCareRequests);
router.get("/hospital-requests/:id", protect, w.myCareRequest);
router.post("/hospital-requests/:id/cancel", protect, w.cancelMyCareRequest);
router.get("/hospitals/catalogue", w.hospitalCatalogue);
router.get("/hospitals/:listingId/care", w.hospitalCarePublic);
router.get("/workspace/:orgId/team", protect, w.team);
router.post("/workspace/:orgId/team/invitations", protect, perUser("org:invite", 30, 60 * 60 * 1000), w.invite);
router.post("/workspace/:orgId/team/invitations/:invitationId/cancel", protect, w.cancelInvitation);
router.put("/workspace/:orgId/team/members/:membershipId", protect, w.updateMember);
router.delete("/workspace/:orgId/team/members/:membershipId", protect, w.removeMember);
router.post("/workspace/:orgId/leave", protect, w.leave);
router.get("/invitations", protect, w.myInvitations);
router.post("/invitations/:id/accept", protect, w.acceptInvitation);
router.post("/invitations/:id/decline", protect, w.declineInvitation);
router.post("/workspace/:orgId/requests/licence-renewal", protect, perUser("org:request", 20, 60 * 60 * 1000), w.startRenewal);
router.post("/workspace/:orgId/requests/ownership-transfer", protect, perUser("org:request", 20, 60 * 60 * 1000), w.startTransfer);
router.get("/requests/incoming", protect, w.incoming);
router.get("/requests/:id", protect, w.getRequest);
router.put("/requests/:id", protect, perUser("org:save", 120, 10 * 60 * 1000), w.updateRequest);
router.put("/requests/:id/files/:kind", protect, perUser("org:upload", 30, 10 * 60 * 1000), singleFile, w.uploadFile);
router.get("/requests/:id/files/:fileId/link", protect, perUser("org:link", 60, 10 * 60 * 1000), w.fileLink);
router.post("/requests/:id/submit", protect, w.submit);
router.post("/requests/:id/cancel", protect, w.cancel);
router.post("/requests/:id/accept", protect, w.accept);
router.post("/requests/:id/decline", protect, w.decline);

module.exports = router;
