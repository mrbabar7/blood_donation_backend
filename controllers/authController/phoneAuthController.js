const crypto = require("crypto");

const { startSession } = require("../../utils/sessionService");
const userModel = require("../../models/userMode");
const phoneOtpModel = require("../../models/phoneOtpModel");
const smsService = require("../../utils/smsService");
const { cleanName, nameProblem } = require("../../utils/accountRules");
const { localize } = require("../../utils/localizedMessages");
const { createNotification } = require("../notificationController");

function getNumberFromEnv(name, fallback, min, max) {
  const value = Number.parseInt(process.env[name], 10);

  if (!Number.isFinite(value)) return fallback;

  return Math.min(max, Math.max(min, value));
}

const OTP_EXPIRY_MINUTES = getNumberFromEnv("OTP_EXPIRY_MINUTES", 5, 1, 10);
const OTP_MAX_ATTEMPTS = getNumberFromEnv("OTP_MAX_ATTEMPTS", 5, 1, 10);

const OTP_RESEND_COOLDOWN_SECONDS = getNumberFromEnv(
  "OTP_RESEND_COOLDOWN_SECONDS",
  60,
  30,
  300,
);

/**
 * Normalize Pakistani mobile numbers to SendPK's expected format:
 * 923001234567 (without the leading +).
 *
 * Accepted examples:
 * +923001234567
 * 923001234567
 * 03001234567
 * 3001234567
 * 00923001234567
 */
function normalizePhone(phone) {
  if (typeof phone !== "string") return null;

  let value = phone.replace(/[\s\-().]/g, "");

  if (value.startsWith("00")) {
    value = value.slice(2);
  }

  if (value.startsWith("+")) {
    value = value.slice(1);
  }

  if (value.startsWith("0")) {
    value = `92${value.slice(1)}`;
  } else if (/^3\d{9}$/.test(value)) {
    value = `92${value}`;
  }

  if (!/^923\d{9}$/.test(value)) {
    return null;
  }

  return value;
}

function generateOtp() {
  return crypto.randomInt(100000, 1000000).toString();
}

function hashOtp(phone, otp) {
  const secret = process.env.OTP_HASH_SECRET;

  if (!smsService.isOtpHashConfigured()) {
    const error = new Error(
      "OTP_HASH_SECRET is missing or invalid. Configure a secure secret of at least 32 characters.",
    );

    error.notConfigured = true;
    error.code = "OTP_HASH_NOT_CONFIGURED";

    throw error;
  }

  return crypto
    .createHmac("sha256", secret)
    .update(`${phone}:${otp}`)
    .digest("hex");
}

function safeHashCompare(first, second) {
  if (
    typeof first !== "string" ||
    typeof second !== "string" ||
    !/^[a-f0-9]{64}$/i.test(first) ||
    !/^[a-f0-9]{64}$/i.test(second)
  ) {
    return false;
  }

  const firstBuffer = Buffer.from(first, "hex");
  const secondBuffer = Buffer.from(second, "hex");

  if (firstBuffer.length !== secondBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(firstBuffer, secondBuffer);
}

function retryAfterSeconds(lastSentAt) {
  const sentAt = new Date(lastSentAt).getTime();

  if (!Number.isFinite(sentAt)) return 0;

  const elapsed = Math.floor((Date.now() - sentAt) / 1000);

  return Math.max(0, OTP_RESEND_COOLDOWN_SECONDS - elapsed);
}

function sendConfigurationError(res, code, message) {
  return res.status(503).json({
    success: false,
    code,
    message,
  });
}

// POST /auth/phone/request-otp
exports.requestPhoneOtp = async (req, res) => {
  try {
    const phone = normalizePhone(req.body?.phone);

    if (!phone) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PHONE",
        message: localize(req, "enterValidPhone"),
      });
    }

    // Check security configuration before creating or updating an OTP record.
    if (!smsService.isOtpHashConfigured()) {
      return sendConfigurationError(
        res,
        "OTP_HASH_NOT_CONFIGURED",
        "Phone verification security is not configured on this server. Please contact support.",
      );
    }

    // Check provider configuration separately so the client can show the
    // correct error rather than treating every failure as a generic SMS issue.
    if (!smsService.isConfigured()) {
      return sendConfigurationError(
        res,
        "SMS_NOT_CONFIGURED",
        "The SMS provider is not configured on this server. Please contact support.",
      );
    }

    const existingOtp = await phoneOtpModel.findOne({ phone });

    if (existingOtp) {
      const remaining = retryAfterSeconds(existingOtp.lastSentAt);

      if (remaining > 0) {
        return res.status(429).json({
          success: false,
          code: "OTP_COOLDOWN",
          retryAfterSeconds: remaining,
          message: `Please wait ${remaining} seconds before requesting another code.`,
        });
      }
    }

    const otp = generateOtp();
    const otpHash = hashOtp(phone, otp);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000);

    // Store only the HMAC hash. Never store the plain OTP.
    const otpRecord = await phoneOtpModel.findOneAndUpdate(
      { phone },
      {
        $set: {
          otpHash,
          expiresAt,
          attempts: 0,
          lastSentAt: now,
        },
      },
      {
        new: true,
        upsert: true,
        setDefaultsOnInsert: true,
      },
    );

    try {
      const result = await smsService.sendOtp(phone, otp);

      return res.status(200).json({
        success: true,
        message: localize(req, "smsCodeSent"),
        expiresInSeconds: OTP_EXPIRY_MINUTES * 60,
        retryAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
        messageId: result.messageId,
      });
    } catch (error) {
      // Delete only this request's OTP. Do not accidentally delete a newer
      // OTP record if another request has replaced it.
      await phoneOtpModel
        .deleteOne({
          _id: otpRecord._id,
          otpHash,
        })
        .catch((cleanupError) => {
          console.error("OTP cleanup error:", cleanupError.message);
        });

      if (error.notConfigured) {
        return res.status(503).json({
          success: false,
          code: error.code || "SMS_NOT_CONFIGURED",
          message: error.message,
        });
      }

      console.error("SendPK SMS error:", {
        code: error.code,
        message: error.message,
        providerStatus: error.providerStatus,
        providerResponse: error.providerResponse,
      });

      return res.status(502).json({
        success: false,
        code: error.code || "SMS_SEND_FAILED",
        message:
          error.message ||
          "The SMS provider could not send your verification code. Please try again.",
      });
    }
  } catch (error) {
    console.error("Request phone OTP error:", {
      code: error.code,
      message: error.message,
    });

    if (error.notConfigured) {
      return sendConfigurationError(
        res,
        error.code || "OTP_HASH_NOT_CONFIGURED",
        error.message,
      );
    }

    return res.status(500).json({
      success: false,
      code: "OTP_REQUEST_FAILED",
      message: localize(req, "couldntSendSmsCode"),
    });
  }
};

// POST /auth/phone/verify-otp
exports.verifyPhoneOtp = async (req, res) => {
  try {
    const phone = normalizePhone(req.body?.phone);
    const otp = String(req.body?.otp ?? "").trim();

    const suppliedName =
      nameProblem(req.body?.name) === null ? cleanName(req.body.name) : "";

    if (!phone || !/^\d{6}$/.test(otp)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PHONE_OR_OTP",
        message: localize(req, "phoneAndCodeRequired"),
      });
    }

    // This check must happen BEFORE looking up or consuming the OTP.
    if (!smsService.isOtpHashConfigured()) {
      return sendConfigurationError(
        res,
        "OTP_HASH_NOT_CONFIGURED",
        "Phone verification security is not configured on this server. Please contact support.",
      );
    }

    const record = await phoneOtpModel.findOne({ phone });

    if (!record) {
      return res.status(401).json({
        success: false,
        code: "OTP_NOT_FOUND",
        message: localize(req, "incorrectOrExpiredCode"),
      });
    }

    if (
      !record.expiresAt ||
      new Date(record.expiresAt).getTime() <= Date.now()
    ) {
      await phoneOtpModel.deleteOne({ _id: record._id });

      return res.status(401).json({
        success: false,
        code: "OTP_EXPIRED",
        message: localize(req, "incorrectOrExpiredCode"),
      });
    }

    if ((record.attempts || 0) >= OTP_MAX_ATTEMPTS) {
      return res.status(429).json({
        success: false,
        code: "OTP_ATTEMPTS_EXCEEDED",
        message: "Too many incorrect attempts. Please request a new code.",
      });
    }

    const submittedHash = hashOtp(phone, otp);

    if (!safeHashCompare(record.otpHash, submittedHash)) {
      await phoneOtpModel.updateOne(
        {
          _id: record._id,
          attempts: { $lt: OTP_MAX_ATTEMPTS },
        },
        {
          $inc: { attempts: 1 },
        },
      );

      return res.status(401).json({
        success: false,
        code: "OTP_INCORRECT",
        message: localize(req, "incorrectOrExpiredCode"),
      });
    }

    // Atomically consume the OTP so it cannot be used a second time.
    // The expiry and attempt conditions are rechecked in the database.
    const consumed = await phoneOtpModel.findOneAndDelete({
      _id: record._id,
      otpHash: submittedHash,
      expiresAt: { $gt: new Date() },
      attempts: { $lt: OTP_MAX_ATTEMPTS },
    });

    if (!consumed) {
      return res.status(401).json({
        success: false,
        code: "OTP_ALREADY_USED",
        message: localize(req, "incorrectOrExpiredCode"),
      });
    }

    let user = await userModel.findOne({ phone });
    let isNewUser = false;

    if (!user) {
      try {
        user = await userModel.create({
          name: suppliedName || "New User",
          phone,
          authProvider: "phone",
          isVerified: true,
        });

        isNewUser = true;
      } catch (error) {
        // Handle simultaneous first-time registrations for the same phone.
        if (error.code !== 11000) {
          throw error;
        }

        user = await userModel.findOne({ phone });

        if (!user) {
          throw error;
        }
      }
    }

    user.isVerified = true;
    user.isOnline = true;

    await user.save();

    if (isNewUser) {
      try {
        await createNotification({
          userId: user._id,
          title: "Welcome to Blood Donation",
          message:
            "Your account is ready. Find donors, post an emergency request, or register as a donor to help save lives.",
          link: "/(tabs)/home",
        });
      } catch (notificationError) {
        console.error(
          "Phone signup welcome notification error:",
          notificationError.message,
        );
      }
    }

    // Keep the existing session architecture and phone-based JWT claims.
    const session = await startSession(user, req, {
      id: user._id,
      phone: user.phone,
    });

    return res.status(200).json({
      success: true,
      token: session.token,
      refreshToken: session.refreshToken,
      sessionExpiresAt: session.sessionExpiresAt,
      user: {
        userId: user._id,
        name: user.name,
        email: user.email || "",
        phone: user.phone,
        profilePicture: user.profilePicture || "",
      },
      isNewUser,
    });
  } catch (error) {
    console.error("Verify phone OTP error:", {
      code: error.code,
      message: error.message,
    });

    if (error.notConfigured) {
      return sendConfigurationError(
        res,
        error.code || "OTP_HASH_NOT_CONFIGURED",
        error.message,
      );
    }

    return res.status(500).json({
      success: false,
      code: "OTP_VERIFICATION_FAILED",
      message: localize(req, "couldntVerifyCode"),
    });
  }
};
