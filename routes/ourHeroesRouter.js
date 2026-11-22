const express = require("express");
const router = express.Router();
const upload = require("../utils/multerMemory");
const { protectAdmin, requirePermission, optionalAdmin } = require("../middlewares/adminAuthMiddleware");
const { PERMISSIONS } = require("../config/adminPermissions");
const {
  listHeroes, getHero, createHero, updateHero, toggleHero, deleteHero, uploadHeroImage,
} = require("../controllers/ourHeroesController");
const heroesAdmin = require("../controllers/admin/heroesAdminController");

// Mounted at /our-heroes and /api/our-heroes (server.js).
//
// Reads are public (the mobile app) but ACTIVE-ONLY: optionalAdmin only lifts
// that restriction for a valid admin token whose role can manage content.
// Every mutation requires the existing admin auth + MANAGE_CONTENT permission,
// the same one that already governs CMS pages and announcements.
const manage = [protectAdmin, requirePermission(PERMISSIONS.MANAGE_CONTENT)];

router.get("/", optionalAdmin, listHeroes);
// Admin-only helpers. Declared BEFORE "/:id" so they are not mistaken for a hero id.
router.get("/admin/stats", ...manage, heroesAdmin.stats);
router.post("/admin/reorder", ...manage, heroesAdmin.reorder);
router.post("/admin/bulk", ...manage, heroesAdmin.bulk);
router.post("/", ...manage, createHero);
router.post("/upload-image", ...manage, upload.single("image"), uploadHeroImage);
router.get("/:id", optionalAdmin, getHero);
router.put("/:id", ...manage, updateHero);
router.patch("/:id/toggle", ...manage, toggleHero);
router.post("/:id/feature", ...manage, heroesAdmin.setFeatured);
router.delete("/:id", ...manage, deleteHero);

module.exports = router;
