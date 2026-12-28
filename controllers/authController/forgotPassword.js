const userModel = require("../../models/userMode");
const { deriveAuthProvider } = require("../../utils/authProvider");
const { createNotification } = require("../notificationController");
const { revokeAllForUser } = require("../../utils/sessionService");
const { sendingEmail } = require("../../email-sender/emailService");
const {
  renderOtpEmail,
} = require("../../email-sender/otpVerificationEmailTemplate");
const { langFor, sendTemplate } = require("../../email-sender/mailer");
const { cleanEmail, cleanCode, issueCode, useCode, dropCodes } = require("../../utils/emailCodes");
const { hashPassword } = require("../../utils/passwords");
const { newPasswordProblem } = require("../../utils/accountRules");
const { localize } = require("../../utils/localizedMessages");
const { refuseCode } = require("./codeResponses");

const forgotPassword = async (req, res) => {
  try {
    const email = cleanEmail(req.body?.email);
    const user = email && (await userModel.findOne({ email }));

    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "No account found with this email" });
    }

    const otp = await issueCode({ userId: user._id, purpose: "reset", email });

    const { subject: otpSubject, html } = renderOtpEmail({
      purpose: "reset",
      name: user.name,
      code: otp,
      lang: langFor(user, req),
    });

    await sendingEmail(email, otpSubject, html);

    // Pass the email back so Expo can store it in state for the next step
    res.status(200).json({
      success: true,
      message: "Reset OTP sent to your email",
      email: email,
    });
  } catch (err) {
    console.error("Forgot Password Error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

const resetPassword = async (req, res) => {
  try {
    const email = cleanEmail(req.body?.email);
    const code = cleanCode(req.body?.otp);
    const newPassword = req.body?.newPassword;
    if (!email || !code) return refuseCode(req, res);

    // Checked first, so a password that is refused does not use up the code.
    const problem = newPasswordProblem(newPassword);
    if (problem) {
      return res.status(400).json({
        success: false,
        field: "password",
        message: localize(req, problem),
      });
    }

    const user = await userModel.findOne({ email });
    if (!user) return refuseCode(req, res);

    const result = await useCode({ userId: user._id, purpose: "reset", email, code });
    if (!result.ok) return refuseCode(req, res, result.reason);

    // Pin the sign-in method before a password exists: a Google/phone account
    // that recovers via email must not silently become a "manual" account.
    if (!user.authProvider) user.authProvider = deriveAuthProvider(user);

    // Securely hash the new password
    user.password = await hashPassword(newPassword);

    user.token = undefined; // Legacy single-token field

    await user.save();
    await dropCodes(user._id);
    // Force logout everywhere: revokes every refresh-token session.
    await revokeAllForUser(user._id, "password_reset");

    sendTemplate(user.email, "passwordChanged", { name: user.name, via: "reset", when: new Date() }, langFor(user, req));
    createNotification({
      userId: user._id,
      title: "Password changed",
      message: "Your password was reset and all devices were signed out. If this wasn't you, reset your password right away and contact support.",
      link: "/(tabs)/profile",
      critical: true,
      emailCopy: false,
    });

    res.status(200).json({
      success: true,
      message:
        "Password updated successfully! Please login with your new password.",
    });
  } catch (err) {
    console.error("Reset Password Error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

module.exports = { forgotPassword, resetPassword };
