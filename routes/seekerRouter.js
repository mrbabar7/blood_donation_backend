const express = require("express");
const router = express.Router();
const { protect, optionalProtect } = require("../middlewares/authMiddleware");
const { searchDonors } = require("../controllers/seekerController/seekerSearchDonor");
const { showLandingPageDonors } = require("../controllers/seekerController/showLandingPageDonors");
const { getNearbyDonors, countNearbyDonors } = require("../controllers/seekerController/nearbyDonors");
const { getDonorDetailsForSeeker } = require("../controllers/seekerController/getDonorDetailsForSeeker");
const {
  subscribeToAvailability,
  unsubscribeFromAvailability,
} = require("../controllers/seekerController/donorAvailabilitySubscription");
const { rateLimit } = require("../middlewares/rateLimitMiddleware");

router.post("/donors/:donorId/notify-available", protect, rateLimit({ windowMs: 60000, max: 30 }), subscribeToAvailability);
router.delete("/donors/:donorId/notify-available", protect, unsubscribeFromAvailability);
router.get("/search", protect, searchDonors);
router.get("/nearby-donors", protect, getNearbyDonors);
router.get("/nearby-donors/count", protect, countNearbyDonors);
router.get("/hero/search", optionalProtect, showLandingPageDonors);
router.get("/details/:donorId", protect, getDonorDetailsForSeeker);

module.exports = router;
