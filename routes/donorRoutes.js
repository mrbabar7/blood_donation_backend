const express = require("express");
const router = express.Router();
const { protect, optionalProtect } = require("../middlewares/authMiddleware");
const { verifyDonorCard } = require("../controllers/donorController/verifyDonorCard");

const {
  deleteProfile,
} = require("../controllers/donorController/deleteProfile");
const {
  checkDonorProfileRegister,
} = require("../controllers/donorController/checkDonorProfileRegister");
const {
  registerAsDonor,
} = require("../controllers/donorController/registerAsDonor");
const {
  updateDonorProfile,
} = require("../controllers/donorController/updateDonorProfile");
const changePassword = require("../controllers/donorController/changePassword");
const {
  getNotifications,
  markReadByRequest,
  markAsRead,
  markAllAsRead,
} = require("../controllers/notificationController");
const {
  deleteAccount,
} = require("../controllers/donor&seekerController/deleteAccount");
const {
  deleteNotification,
  deleteManyNotifications,
} = require("../controllers/donor&seekerController/deleteNotification");

router.delete("/delete-profile", protect, deleteProfile);
router.put("/change-password", protect, changePassword);
router.delete("/delete-account", protect, deleteAccount);
router.get("/status", protect, checkDonorProfileRegister);
router.post("/register", protect, registerAsDonor);
router.put("/update-profile", protect, updateDonorProfile);
router.get("/notifications/get-all", protect, getNotifications);
router.delete("/notifications/:id/delete", protect, deleteNotification);
// Selection-mode bulk delete (body: { ids: string[] }).
router.post("/notifications/delete-many", protect, deleteManyNotifications);
router.post("/notifications/read-all", protect, markAllAsRead);
router.post("/notifications/:id/read", protect, markAsRead);
// Opening / acting on a request clears the notifications about it (idempotent).
router.post("/notifications/by-request/:requestId/read", protect, markReadByRequest);

router.get("/verify/:donorId", verifyDonorCard);

module.exports = router;
