// Request Lifecycle API, mounted at /v2. Every route needs sign-in. Routes that change
// something also refuse app versions the operator no longer supports (owner decision D-5).
const express = require("express");
const { protect } = require("../middlewares/authMiddleware");
const { requireSupportedAppVersion } = require("../middlewares/requestActionVersionGate");
const { idempotency } = require("../middlewares/idempotency");
const { rateLimit } = require("../middlewares/rateLimitMiddleware");
const controller = require("../controllers/requestLifecycleController");
const { evidenceUpload } = require("../middlewares/evidenceUpload");

const router = express.Router();

// How many donors one person can contact is decided in services/requestLifecycle/sendLimit.js
// (100 an hour). This only stops a script that keeps sending calls that get refused. It
// comes after `idempotency`, so a repeated tap or a network retry never counts.
const sendAttempts = rateLimit({ name: "lc:send-attempts", max: 300, windowMs: 60 * 60 * 1000, keyFn: (req) => String(req.user._id || req.user.id) });

// Create, edit, read and respond.
router.post("/requests", protect, requireSupportedAppVersion, idempotency, sendAttempts, controller.createRequest);
router.patch("/requests/:id", protect, requireSupportedAppVersion, controller.editRequest);
router.get("/cards/:id", protect, controller.getCard);
router.post("/cards/:id/actions/:action", protect, requireSupportedAppVersion, idempotency, controller.act);

// Add / Find Another Donor for the same Unit, and Release All.
router.post("/requests/:id/donors", protect, requireSupportedAppVersion, idempotency, sendAttempts, controller.addDonor);
router.post("/donor/release-all", protect, requireSupportedAppVersion, idempotency, controller.releaseAll);

// How many donors the signed-in user can still contact this hour.
router.get("/send-limit", protect, controller.getSendLimit);

// Requests Active / History and the Home dock.
router.get("/cards", protect, controller.listCards);
router.get("/home", protect, controller.home);
router.post("/cards/:id/hide", protect, requireSupportedAppVersion, idempotency, controller.hideFromMyList);
router.post("/cards/:id/rating", protect, requireSupportedAppVersion, idempotency, controller.rateDonor);

// Report a Problem.
router.post("/cards/:id/problem-report", protect, requireSupportedAppVersion, idempotency, controller.reportProblem);

// Needs Attention evidence, the Admin outcome appeal and restrictions (FD 13).
router.post("/cards/:id/evidence", protect, requireSupportedAppVersion, idempotency, evidenceUpload, controller.addEvidence);
router.post("/cards/:id/appeal", protect, requireSupportedAppVersion, idempotency, controller.appeal);
router.get("/restrictions", protect, controller.myRestrictions);
router.post("/restrictions/:id/appeal", protect, requireSupportedAppVersion, idempotency, controller.appealRestriction);

// Streak Parent Campaign (FD 11; UI/UX H). Created with POST /requests, method "streak".
router.get("/suggestions", protect, controller.suggestDonors);
router.get("/campaigns/:id", protect, controller.getCampaign);
router.post("/campaigns/:id/actions/:action", protect, requireSupportedAppVersion, idempotency, controller.campaignAction);
router.post("/campaigns/:id/units/:unitId/donor", protect, requireSupportedAppVersion, idempotency, sendAttempts, controller.findAnotherDonor);

// Appointment Request (FD 10; UI/UX I). Created with POST /requests, method "appointment".
router.get("/appointments/:id", protect, controller.getAppointment);
router.post("/appointments/:id/date", protect, requireSupportedAppVersion, idempotency, controller.changeAppointmentDate);
router.post("/appointments/:id/units/:unitId/donor", protect, requireSupportedAppVersion, idempotency, sendAttempts, controller.findAppointmentDonor);

module.exports = router;
