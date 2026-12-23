// New Request Lifecycle API (engine "v2"), mounted at /v2. Every route is behind
// sign-in and the REQUEST_LIFECYCLE_V2 switch (OFF by default: 404 until the owner
// enables it). Endpoints are added step by step in Phase 1.
const express = require("express");
const { protect } = require("../middlewares/authMiddleware");
const { isLifecycleV2Enabled, requireLifecycleV2 } = require("../services/requestLifecycle/flag");
const { idempotency } = require("../middlewares/idempotency");
const controller = require("../controllers/requestLifecycleController");
const { evidenceUpload } = require("../middlewares/evidenceUpload");

const router = express.Router();

// Which engine creates new requests for this user. Not behind the switch: it is
// how the app learns the switch is off. The app follows this answer only (TB-5).
router.get("/engine", protect, async (req, res) => {
  const on = await isLifecycleV2Enabled();
  res.status(200).json({ success: true, engine: on ? "v2" : "legacy" });
});

// Phase 1, Step 3: create, edit, read and respond.
router.post("/requests", protect, requireLifecycleV2, idempotency, controller.createRequest);
router.patch("/requests/:id", protect, requireLifecycleV2, controller.editRequest);
router.get("/cards/:id", protect, requireLifecycleV2, controller.getCard);
router.post("/cards/:id/actions/:action", protect, requireLifecycleV2, idempotency, controller.act);

// Phase 1, Step 4: Add / Find Another Donor for the same Unit, and Release All.
router.post("/requests/:id/donors", protect, requireLifecycleV2, idempotency, controller.addDonor);
router.post("/donor/release-all", protect, requireLifecycleV2, idempotency, controller.releaseAll);

// Phase 1, Step 8: Requests Active / History and the Home dock.
router.get("/cards", protect, requireLifecycleV2, controller.listCards);
router.get("/home", protect, requireLifecycleV2, controller.home);

// Phase 1, Step 9: Report a Problem.
router.post("/cards/:id/problem-report", protect, requireLifecycleV2, idempotency, controller.reportProblem);

// Needs Attention evidence, the Admin outcome appeal and restrictions (FD 13).
router.post("/cards/:id/evidence", protect, requireLifecycleV2, idempotency, evidenceUpload, controller.addEvidence);
router.post("/cards/:id/appeal", protect, requireLifecycleV2, idempotency, controller.appeal);
router.get("/restrictions", protect, requireLifecycleV2, controller.myRestrictions);
router.post("/restrictions/:id/appeal", protect, requireLifecycleV2, idempotency, controller.appealRestriction);

// Streak Parent Campaign (FD 11; UI/UX H). Created with POST /requests, method "streak".
router.get("/suggestions", protect, requireLifecycleV2, controller.suggestDonors);
router.get("/campaigns/:id", protect, requireLifecycleV2, controller.getCampaign);
router.post("/campaigns/:id/actions/:action", protect, requireLifecycleV2, idempotency, controller.campaignAction);
router.post("/campaigns/:id/units/:unitId/donor", protect, requireLifecycleV2, idempotency, controller.findAnotherDonor);

// Appointment Request (FD 10; UI/UX I). Created with POST /requests, method "appointment".
router.get("/appointments/:id", protect, requireLifecycleV2, controller.getAppointment);
router.post("/appointments/:id/date", protect, requireLifecycleV2, idempotency, controller.changeAppointmentDate);
router.post("/appointments/:id/units/:unitId/donor", protect, requireLifecycleV2, idempotency, controller.findAppointmentDonor);

module.exports = router;
