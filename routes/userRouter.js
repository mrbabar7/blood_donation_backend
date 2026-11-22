const express = require("express");
const router = express.Router();
const userController = require("../controllers/accountController/userController");
const preferences = require("../controllers/accountController/preferencesController");
const { protect } = require("../middlewares/authMiddleware");
const { rateLimit } = require("../middlewares/rateLimitMiddleware");

// Identity changes send SMS/email and accept codes, so they are limited per
// signed-in user (on top of a per-IP counter) to stop code guessing and
// SMS/email cost abuse. Runs after `protect`, so req.user is set.
const TEN_MIN = 10 * 60 * 1000;
const byUser = (req) => (req.user ? String(req.user.id || req.user._id) : null);
const identityLimit = (name, max) => [
  rateLimit({ windowMs: TEN_MIN, max: max * 6, name: `${name}:ip` }),
  rateLimit({ windowMs: TEN_MIN, max, keyFn: byUser, name: `${name}:user` }),
];

router.get("/profile", protect, userController.getUserProfile);
router.put("/profile", protect, userController.updatePersonalInfo);
router.put("/profile-picture", protect, userController.updateProfilePicture);
router.put("/change-password", protect, userController.changePassword);

// 2-Step Email Change
router.post(
  "/request-email-change",
  protect,
  ...identityLimit("email-change-request", 5),
  userController.requestEmailChange,
);
router.post(
  "/resend-email-change-otp",
  protect,
  ...identityLimit("email-change-resend", 5),
  userController.resendEmailChangeOtp,
);
router.post(
  "/verify-email-change",
  protect,
  ...identityLimit("email-change-verify", 10),
  userController.verifyEmailChange,
);

// 2-Step Phone Change / Add (SMS code via the existing Twilio Verify service)
router.post(
  "/request-phone-change",
  protect,
  ...identityLimit("phone-change-request", 5),
  userController.requestPhoneChange,
);
router.post(
  "/verify-phone-change",
  protect,
  ...identityLimit("phone-change-verify", 10),
  userController.verifyPhoneChange,
);

// Notification preferences + quiet hours, and blocked users (Profile screens)
router.get("/preferences", protect, preferences.getPreferences);
router.put("/preferences", protect, preferences.updatePreferences);
router.get("/blocked", protect, preferences.listBlocked);
router.post("/block/:userId", protect, preferences.blockUser);
router.delete("/block/:userId", protect, preferences.unblockUser);

// Account Deletion
router.delete("/delete-account", protect, userController.deleteAccount);

module.exports = router;
