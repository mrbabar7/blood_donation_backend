// New Blood Bank stock, bag by bag: /organizations/workspace/:orgId/blood-stock
// Every route answers 404 while the new Blood Bank is switched off (services/bloodBank/switch.js).
// Every change needs an Idempotency-Key header.
const express = require("express");
const { protect } = require("../middlewares/authMiddleware");
const { rateLimit } = require("../middlewares/rateLimitMiddleware");
const { guard } = require("../services/bloodBank/switch");
const c = require("../controllers/bloodStockController");

const router = express.Router({ mergeParams: true });
const limit = rateLimit({ name: "blood:stock", max: 300, windowMs: 10 * 60 * 1000, keyFn: (req) => req.user && String(req.user._id || req.user.id) });

router.use(guard, protect);
router.get("/", c.overview);
router.get("/batches", c.batches);
router.get("/batches/:batchId", c.batch);
router.get("/units/:unitId", c.unitHistory);
router.get("/history", c.history);
router.post("/batches", limit, c.receive);
router.post("/batches/:batchId/clear", limit, c.clear);
router.post("/batches/:batchId/back-to-testing", limit, c.backToTesting);
router.post("/batches/:batchId/discard", limit, c.discard);
router.post("/batches/:batchId/transfer", limit, c.transfer);

module.exports = router;
