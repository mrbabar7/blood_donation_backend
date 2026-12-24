// New Request Lifecycle API (engine "v2"), mounted at /v2. Every route is behind
// sign-in and the REQUEST_LIFECYCLE_V2 switch (OFF by default: 404 until the owner
// enables it). Creating a request needs the switch on; every other route also serves
// the people of a request that already exists, so switching off never strands one.
const express = require("express");
const { protect } = require("../middlewares/authMiddleware");
const { isLifecycleV2Enabled, requireLifecycleV2, requireLifecycleAccess } = require("../services/requestLifecycle/flag");
const { userHasLifecycleRequests } = require("../services/requestLifecycle/existingRequests");
const { idempotency } = require("../middlewares/idempotency");
const controller = require("../controllers/requestLifecycleController");
const { evidenceUpload } = require("../middlewares/evidenceUpload");

const router = express.Router();

// Which engine creates new requests for this user. Not behind the switch: it is
// how the app learns the switch is off. The app follows this answer only (TB-5).
// `manageV2`: this user can open requests of the new engine: always while it is on,
// and after it went off when they still have some.
router.get("/engine", protect, async (req, res, next) => {
  try {
    const on = await isLifecycleV2Enabled();
    const manageV2 = on || (await userHasLifecycleRequests(req.user.id || req.user._id));
    res.status(200).json({ success: true, engine: on ? "v2" : "legacy", manageV2 });
  } catch (err) {
    next(err);
  }
});

// Phase 1, Step 3: create, edit, read and respond.
router.post("/requests", protect, requireLifecycleV2, idempotency, controller.createRequest);
router.patch("/requests/:id", protect, requireLifecycleAccess, controller.editRequest);
router.get("/cards/:id", protect, requireLifecycleAccess, controller.getCard);
router.post("/cards/:id/actions/:action", protect, requireLifecycleAccess, idempotency, controller.act);

// Phase 1, Step 4: Add / Find Another Donor for the same Unit, and Release All.
router.post("/requests/:id/donors", protect, requireLifecycleAccess, idempotency, controller.addDonor);
router.post("/donor/release-all", protect, requireLifecycleAccess, idempotency, controller.releaseAll);

// Phase 1, Step 8: Requests Active / History and the Home dock.
router.get("/cards", protect, requireLifecycleAccess, controller.listCards);
router.get("/home", protect, requireLifecycleAccess, controller.home);

// Phase 1, Step 9: Report a Problem.
router.post("/cards/:id/problem-report", protect, requireLifecycleAccess, idempotency, controller.reportProblem);

// Needs Attention evidence, the Admin outcome appeal and restrictions (FD 13).
router.post("/cards/:id/evidence", protect, requireLifecycleAccess, idempotency, evidenceUpload, controller.addEvidence);
router.post("/cards/:id/appeal", protect, requireLifecycleAccess, idempotency, controller.appeal);
router.get("/restrictions", protect, requireLifecycleAccess, controller.myRestrictions);
router.post("/restrictions/:id/appeal", protect, requireLifecycleAccess, idempotency, controller.appealRestriction);

// Streak Parent Campaign (FD 11; UI/UX H). Created with POST /requests, method "streak".
router.get("/suggestions", protect, requireLifecycleAccess, controller.suggestDonors);
router.get("/campaigns/:id", protect, requireLifecycleAccess, controller.getCampaign);
router.post("/campaigns/:id/actions/:action", protect, requireLifecycleAccess, idempotency, controller.campaignAction);
router.post("/campaigns/:id/units/:unitId/donor", protect, requireLifecycleAccess, idempotency, controller.findAnotherDonor);

// Appointment Request (FD 10; UI/UX I). Created with POST /requests, method "appointment".
router.get("/appointments/:id", protect, requireLifecycleAccess, controller.getAppointment);
router.post("/appointments/:id/date", protect, requireLifecycleAccess, idempotency, controller.changeAppointmentDate);
router.post("/appointments/:id/units/:unitId/donor", protect, requireLifecycleAccess, idempotency, controller.findAppointmentDonor);

module.exports = router;
