const express = require("express");
const passport = require("passport");
const {
  startSession,
  startPendingSession,
} = require("../utils/sessionService");
const { ACCESS_TOKEN_TTL_MS } = require("../config/sessionPolicy");
const { sendLoginAlert, rememberLang } = require("../email-sender/mailer");
const { callbackUrl, returnUrlFor, isChallenge, signState, readState } = require("../config/googleSignIn");
const router = express.Router();
const dotenv = require("dotenv");
dotenv.config();

const webUrl = () => process.env.PUBLIC_WEB_URL || (process.env.NODE_ENV === "production" ? "https://app.example.com" : "http://localhost:5173");

const withQuery = (url, query) => `${url}${url.includes("?") ? "&" : "?"}${query}`;

// 1. Initiate Google Login
router.get("/google", (req, res, next) => {
  const platform = req.query.platform === "mobile" ? "mobile" : "web";
  const returnUrl = platform === "mobile" ? returnUrlFor(req.query.redirect_uri) : undefined;
  const challenge = req.query.code_challenge;
  if (returnUrl === null || (challenge !== undefined && !isChallenge(challenge))) {
    return res.status(400).json({ success: false, code: "INVALID_SIGN_IN_REQUEST", message: "This sign-in link is not valid. Please start again from the app." });
  }

  if (!callbackUrl()) return sendBack({ platform, returnUrl }, res, "failed");

  passport.authenticate("google", {
    scope: ["profile", "email"],
    state: signState({ platform, returnUrl, challenge }),
    session: false,
  })(req, res, next);
});

// The state is checked before Google's answer is used, so a link made by someone else
// neither signs anyone in nor creates an account.
const checkState = (req, res, next) => {
  req.signIn = readState(req.query.state);
  if (req.signIn) return next();
  return res.status(400).json({ success: false, code: "INVALID_SIGN_IN_REQUEST", message: "This sign-in link is not valid or has expired. Please start again from the app." });
};

const sendBack = (signIn, res, error) =>
  res.redirect(signIn.platform === "mobile" ? withQuery(signIn.returnUrl, `error=${error}`) : `${webUrl()}/login?error=${error}`);

// 2. Google OAuth Callback
router.get(
  "/google/callback",
  checkState,
  (req, res, next) =>
    passport.authenticate("google", { session: false }, (err, user) => {
      if (err) console.error("Google sign-in error:", err.message);
      if (err || !user) return sendBack(req.signIn, res, err ? "failed" : "cancelled");
      req.user = user;
      return next();
    })(req, res, next),
  async (req, res) => {
    try {
      const user = req.user;

      // Existing Google users get a sign-in alert (new users already got a
      // welcome email from config/passport.js).
      if (!user.isNewGoogleUser) {
        rememberLang(user, req);
        sendLoginAlert(user, req, "google");
      }

      // IF MOBILE APP
      if (req.signIn.platform === "mobile") {
        // Neither tokens nor personal details travel in the redirect URL (it can be
        // logged / seen by other apps that register the scheme). Only a one-time,
        // 2-minute code does; the app exchanges it over HTTPS at POST /auth/google/exchange.
        const code = await startPendingSession(user, req, req.signIn.challenge);
        return res.redirect(withQuery(req.signIn.returnUrl, `code=${encodeURIComponent(code)}`));
      }

      // IF WEB APP
      const session = await startSession(user, req);
      res.cookie("token", session.token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "none",
        maxAge: ACCESS_TOKEN_TTL_MS,
        path: "/",
      });

      return res.redirect(`${webUrl()}/google-auth-success`);
    } catch (err) {
      console.error("OAuth Error:", err.message);
      return sendBack(req.signIn, res, "failed");
    }
  },
);

module.exports = router;
