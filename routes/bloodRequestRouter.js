// Asking a blood bank for blood (new Blood Bank), for the person who asks: /blood-requests
// Every route answers 404 while the new Blood Bank is switched off. Every change needs an
// Idempotency-Key header.
const express = require("express");
const { protect } = require("../middlewares/authMiddleware");
const { rateLimit } = require("../middlewares/rateLimitMiddleware");
const { guard } = require("../services/bloodBank/switch");
const c = require("../controllers/bloodRequestController");

const router = express.Router();
const perUser = (name, max, minutes) => rateLimit({ name, max, windowMs: minutes * 60 * 1000, keyFn: (req) => req.user && String(req.user._id || req.user.id) });
const change = perUser("blood:request:change", 60, 10);

router.use(guard, protect);
router.get("/", c.mine);
router.post("/", perUser("blood:request:create", 20, 60), c.create);
router.get("/:id", c.getMine);
router.post("/:id/cancel", change, c.cancel);
router.post("/:id/answer", change, c.answer);
router.put("/:id/contact", change, c.editContact);

module.exports = router;
