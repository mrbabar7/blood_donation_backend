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

module.exports = router;
