const { sendingEmail } = require("../../email-sender/emailService");
const { renderOtpEmail } = require("../../email-sender/otpVerificationEmailTemplate");
const { langFor, rememberLang, sendTemplate } = require("../../email-sender/mailer");
const userModel = require("../../models/userMode");
const { createNotification } = require("../notificationController");
const { startSession } = require("../../utils/sessionService");
const { ACCESS_TOKEN_TTL_MS } = require("../../config/sessionPolicy");
const { localize } = require("../../utils/localizedMessages");
const { cleanEmail, cleanCode, issueCode, useCode } = require("../../utils/emailCodes");
const { refuseCode } = require("./codeResponses");

// Confirms the address of a new account and signs it in. An account that is already
// confirmed signs in with its password, never here.
const verifyOTP = async (req, res) => {
  try {
    const email = cleanEmail(req.body?.email);
    const code = cleanCode(req.body?.otp);
    if (!email || !code) return refuseCode(req, res);

    const user = await userModel.findOne({ email });
    if (!user || user.isVerified) return refuseCode(req, res);

    const result = await useCode({ userId: user._id, purpose: "verify", email, code });
    if (!result.ok) return refuseCode(req, res, result.reason);

    if (user.isBanned) {
      return res.status(403).json({
        success: false,
        code: "ACCOUNT_SUSPENDED",
        message: "This account has been suspended. Contact support.",
      });
    }

    user.isVerified = true;
    rememberLang(user, req);
    await user.save();

    // Welcome email (fire-and-forget — never blocks or breaks verification).
    sendTemplate(user.email, "welcome", { name: user.name }, langFor(user, req));
    createNotification({
      userId: user._id,
      title: "Welcome to Blood Donation",
      message: "Your account is verified and ready. Find donors, post an emergency request, or register as a donor to help save lives.",
      link: "/(tabs)/home",
      emailCopy: false,
    });

    // Session + tokens (same policy as login.js)
    const session = await startSession(user, req, { email: user.email, id: user._id, _id: user._id });

    // 1. Keep cookie for background compatibility
    res.cookie("token", session.token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "none",
      maxAge: ACCESS_TOKEN_TTL_MS,
    });

    // 2. Return JSON with the token for Mobile SecureStore
    res.status(200).json({
      success: true,
      message: localize(req, "accountVerifiedSuccess"),
      token: session.token, // <--- CRITICAL FOR EXPO (access token)
      refreshToken: session.refreshToken,
      sessionExpiresAt: session.sessionExpiresAt,
      user: {
        userId: user._id,
        name: user.name,
        email: user.email,
        profilePicture: user.profilePicture || "",
      },
    });
  } catch (err) {
    console.error("Verify Error:", err);
    res
      .status(500)
      .json({ success: false, message: localize(req, "serverErrorVerification") });
  }
};

const resendOTP = async (req, res) => {
  try {
    const email = cleanEmail(req.body?.email);
    const user = email && (await userModel.findOne({ email }));

    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: localize(req, "userNotFound") });
    }

    if (user.isVerified) {
      return res.status(400).json({
        success: false,
        code: "ALREADY_VERIFIED",
        message: localize(req, "emailAlreadyVerified"),
      });
    }

    const code = await issueCode({ userId: user._id, purpose: "verify", email });
    const { subject, html: htmlContent } = renderOtpEmail({
      purpose: "resend",
      name: user.name,
      code,
      lang: langFor(user, req),
    });

    await sendingEmail(email, subject, htmlContent);

    res
      .status(200)
      .json({ success: true, message: localize(req, "newOtpSent") });
  } catch (err) {
    console.error("Resend Error:", err);
    res
      .status(500)
      .json({ success: false, message: localize(req, "serverErrorResend") });
  }
};

module.exports = { verifyOTP, resendOTP };
