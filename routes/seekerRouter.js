const express = require("express");
const router = express.Router();
const { protect, optionalProtect } = require("../middlewares/authMiddleware");
const { searchDonors } = require("../controllers/seekerController/seekerSearchDonor");
const { showLandingPageDonors } = require("../controllers/seekerController/showLandingPageDonors");
const { getNearbyDonors } = require("../controllers/seekerController/nearbyDonors");
const { getDonorDetailsForSeeker } = require("../controllers/seekerController/getDonorDetailsForSeeker");
const {
  subscribeToAvailability,
  unsubscribeFromAvailability,
} = require("../controllers/seekerController/donorAvailabilitySubscription");
const { rateLimit } = require("../middlewares/rateLimitMiddleware");
const { retiredRequestEndpoint } = require("../middlewares/requestActionVersionGate");

router.post("/donors/:donorId/notify-available", protect, rateLimit({ windowMs: 60000, max: 30 }), subscribeToAvailability);
router.delete("/donors/:donorId/notify-available", protect, unsubscribeFromAvailability);
router.get("/search", protect, searchDonors);
router.get("/nearby-donors", protect, getNearbyDonors);
router.get("/hero/search", optionalProtect, showLandingPageDonors);
router.get("/details/:donorId", protect, getDonorDetailsForSeeker);

// Blood requests live under /v2 (routes/requestLifecycleRouter.js). App builds that
// still call the previous endpoints are asked to update.
router.post("/send-request/:donorId", protect, retiredRequestEndpoint);
router.delete("/cancel-request/:donorId", protect, retiredRequestEndpoint);
router.post("/complete", protect, retiredRequestEndpoint);
router.get("/my-requests", protect, retiredRequestEndpoint);
router.get("/my-requests/counts", protect, retiredRequestEndpoint);
router.post("/requests/:requestId/:action", protect, retiredRequestEndpoint);

module.exports = router;
