const express = require("express");

const { completeHandoff } = require("../utils/sessionService");

const { rateLimit } = require("../middlewares/rateLimitMiddleware");

const router = express.Router();

// Mobile Google sign-in:
// Exchanges the one-time code received through the OAuth redirect
// for the actual access token, refresh token, and authenticated user.
router.post(
  "/google/exchange",
  rateLimit({ windowMs: 60000, max: 20 }),
  async (req, res) => {
    try {
      const result = await completeHandoff(req.body?.code, req);

      if (!result) {
        return res.status(401).json({
          success: false,
          code: "HANDOFF_INVALID",
          message: "Sign-in link expired. Please try again.",
        });
      }

      const { user } = result;

      return res.status(200).json({
        success: true,
        token: result.token,
        refreshToken: result.refreshToken,
        sessionExpiresAt: result.sessionExpiresAt,
        user: {
          userId: user._id,
          name: user.name,
          email: user.email,
          profilePicture: user.profilePicture || "",
        },
      });
    } catch (err) {
      console.error("Google exchange error:", err.message);

      return res.status(500).json({
        success: false,
        message: "Could not complete sign-in",
      });
    }
  },
);

module.exports = router;
