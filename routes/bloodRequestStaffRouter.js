// Requests a blood bank receives: /organizations/workspace/:orgId/blood-requests
// Same Idempotency-Key rules as routes/bloodStockRouter.js.
const express = require("express");
const { protect } = require("../middlewares/authMiddleware");
const { rateLimit } = require("../middlewares/rateLimitMiddleware");
const { guard } = require("../services/bloodBank/setup");
const c = require("../controllers/bloodRequestController");

const router = express.Router({ mergeParams: true });
const limit = rateLimit({ name: "blood:staff", max: 300, windowMs: 10 * 60 * 1000, keyFn: (req) => req.user && String(req.user._id || req.user.id) });

router.use(guard, protect);
router.get("/", c.list);
// Before "/:id", so these words aren't read as a request id.
router.get("/settings", c.settings);
router.get("/report", c.report);
router.put("/settings", limit, c.updateSettings);
router.get("/:id", c.get);
router.get("/:id/bags", c.bagsFor);
router.post("/:id/open", limit, c.open);
router.post("/:id/ask", limit, c.ask);
router.post("/:id/hold", limit, c.hold);
router.post("/:id/ready", limit, c.markReady);
router.post("/:id/bags", limit, c.change);
router.post("/:id/extend", limit, c.extend);
router.post("/:id/handover", limit, c.handover);
router.post("/:id/decline", limit, c.decline);

module.exports = router;
