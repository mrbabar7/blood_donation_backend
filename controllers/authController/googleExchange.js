const { completeHandoff } = require("../../utils/sessionService");

// Swaps the one-time code from the Google redirect for the real tokens.
module.exports = async (req, res) => {
  try {
    const result = await completeHandoff(req.body?.code, req, req.body?.codeVerifier);
    if (!result) {
      return res.status(401).json({ success: false, code: "HANDOFF_INVALID", message: "Sign-in link expired. Please try again." });
    }
    const { user } = result;
    res.status(200).json({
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
    res.status(500).json({ success: false, message: "Could not complete sign-in" });
  }
};
