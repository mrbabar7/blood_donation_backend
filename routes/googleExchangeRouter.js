const express = require("express");
const googleExchange = require("../controllers/authController/googleExchange");
const { rateLimit } = require("../middlewares/rateLimitMiddleware");

const router = express.Router();

router.post("/google/exchange", rateLimit({ windowMs: 60000, max: 20 }), googleExchange);

module.exports = router;
