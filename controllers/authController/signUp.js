const userModel = require("../../models/userMode");
const { sendingEmail } = require("../../email-sender/emailService");
const {
  renderOtpEmail,
} = require("../../email-sender/otpVerificationEmailTemplate");
const { langFor, rememberLang, sendTemplate, sendToUser } = require("../../email-sender/mailer");
const { hashPassword } = require("../../utils/passwords");
const { issueCode } = require("../../utils/emailCodes");
const { localize } = require("../../utils/localizedMessages");

const signUp = async (req, res) => {
  try {
    const { name, email, password } = req.body;
    // 1. The values themselves are checked in middlewares/authValidation.js
    const existingUser = await userModel.findOne({ email });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        field: "email",
        message: localize(req, "userAlreadyExists"),
      });
    }

    // 2. Security: Hash Password
    const hashedPassword = await hashPassword(password);

    // 3. Create User (Unverified Status)
    const user = await userModel.create({
      name,
      email,
      password: hashedPassword,
      authProvider: "manual",
      isVerified: false, // Explicitly set false until OTP is verified
      language: langFor(null, req),
    });

    // 4. Verification code (5 minutes), sent by email
    const otp = await issueCode({ userId: user._id, purpose: "verify", email: user.email });
    const { subject, html: htmlContent } = renderOtpEmail({
      purpose: "verify",
      name,
      code: otp,
      lang: langFor(null, req),
    });

    await sendingEmail(email, subject, htmlContent);

    // 5. Response for Expo
    // We return the email so the app can use it in the 'Verify OTP' fetch call
    res.status(201).json({
      success: true,
      message: localize(req, "signupSuccessOtpSent"),
      user: {
        name,
        email, // Expo will need this for the next screen
      },
    });
  } catch (err) {
    // Two sign-ups with one address at the same moment
    if (err?.code === 11000) {
      return res.status(400).json({ success: false, field: "email", message: localize(req, "userAlreadyExists") });
    }
    console.error("SignUp Error:", err);
    res.status(500).json({
      success: false,
      message: localize(req, "serverErrorSignup"),
    });
  }
};

module.exports = signUp;
