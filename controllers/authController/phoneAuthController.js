// const { startSession } = require("../../utils/sessionService");
// const userModel = require("../../models/userMode");
// const smsService = require("../../utils/smsService");
// const { localize } = require("../../utils/localizedMessages");
// const { createNotification } = require("../notificationController");

// // Basic E.164-ish sanity check — real validation happens on Twilio's side.
// function isValidPhone(phone) {
//   return typeof phone === "string" && /^\+?[1-9]\d{7,14}$/.test(phone.replace(/[\s-]/g, ""));
// }

// // POST /auth/phone/request-otp
// exports.requestPhoneOtp = async (req, res) => {
//   try {
//     const { phone } = req.body;
//     if (!isValidPhone(phone)) {
//       return res.status(400).json({ success: false, message: localize(req, "enterValidPhone") });
//     }

//     await smsService.sendOtp(phone);
//     res.status(200).json({ success: true, message: localize(req, "smsCodeSent") });
//   } catch (error) {
//     if (error.notConfigured) {
//       return res.status(501).json({ success: false, message: error.message });
//     }
//     console.error("Twilio send OTP error:", error.message);
//     res.status(500).json({ success: false, message: localize(req, "couldntSendSmsCode") });
//   }
// };

// // POST /auth/phone/verify-otp — finds or creates a User by phone number, then
// // signs them in exactly like email login (same JWT shape, same client contract).
// exports.verifyPhoneOtp = async (req, res) => {
//   try {
//     const { phone, otp, name } = req.body;
//     if (!isValidPhone(phone) || !otp) {
//       return res.status(400).json({ success: false, message: localize(req, "phoneAndCodeRequired") });
//     }

//     const approved = await smsService.checkOtp(phone, otp);
//     if (!approved) {
//       return res.status(401).json({ success: false, message: localize(req, "incorrectOrExpiredCode") });
//     }

//     let user = await userModel.findOne({ phone });
//     let isNewUser = false;

//     if (!user) {
//       // First time signing in with this number — create a phone-only account.
//       // No email is collected here; anything in the app that emails the user
//       // (contact replies, receipts) won't apply until they add one later.
//       user = await userModel.create({
//         name: name || "New User",
//         phone,
//         authProvider: "phone",
//         isVerified: true,
//       });
//       isNewUser = true;
//       createNotification({
//         userId: user._id,
//         title: "Welcome to Blood Donation",
//         message: "Your account is ready. Find donors, post an emergency request, or register as a donor to help save lives.",
//         link: "/(tabs)/home",
//       });
//     }

//     user.isOnline = true;
//     await user.save();

//     const session = await startSession(user, req, { id: user._id, phone: user.phone });

//     res.status(200).json({
//       success: true,
//       token: session.token,
//       refreshToken: session.refreshToken,
//       sessionExpiresAt: session.sessionExpiresAt,
//       user: { userId: user._id, name: user.name, email: user.email || "", phone: user.phone, profilePicture: user.profilePicture || "" },
//       isNewUser,
//     });
//   } catch (error) {
//     if (error.notConfigured) {
//       return res.status(501).json({ success: false, message: error.message });
//     }
//     console.error("Twilio verify OTP error:", error.message);
//     res.status(500).json({ success: false, message: localize(req, "couldntVerifyCode") });
//   }
// };

const crypto = require("crypto");

const { startSession } = require("../../utils/sessionService");
const userModel = require("../../models/userMode");
const phoneOtpModel = require("../../models/phoneOtpModel");
const smsService = require("../../utils/smsService");
const { localize } = require("../../utils/localizedMessages");
const { createNotification } = require("../notificationController");

const OTP_LENGTH = 6;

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

  if (!secret || secret.includes("YOUR_") || secret.length < 32) {
    const error = new Error("OTP_HASH_SECRET is missing or too short.");
    error.notConfigured = true;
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
    first.length !== second.length
  ) {
    return false;
  }

  return crypto.timingSafeEqual(
    Buffer.from(first, "hex"),
    Buffer.from(second, "hex"),
  );
}

function retryAfterSeconds(lastSentAt) {
  const elapsed = Math.floor(
    (Date.now() - new Date(lastSentAt).getTime()) / 1000,
  );

  return Math.max(0, OTP_RESEND_COOLDOWN_SECONDS - elapsed);
}

// POST /auth/phone/request-otp
exports.requestPhoneOtp = async (req, res) => {
  try {
    const phone = normalizePhone(req.body?.phone);

    if (!phone) {
      return res.status(400).json({
        success: false,
        message: localize(req, "enterValidPhone"),
      });
    }

    if (!smsService.isConfigured()) {
      return res.status(503).json({
        success: false,
        code: "SMS_NOT_CONFIGURED",
        message: "Phone verification is not configured on this server.",
      });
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

    // Store only the hash, never the actual OTP.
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
      // Remove only the OTP created by this request.
      await phoneOtpModel.deleteOne({
        _id: otpRecord._id,
        otpHash,
      });

      if (error.notConfigured) {
        return res.status(503).json({
          success: false,
          code: "SMS_NOT_CONFIGURED",
          message: error.message,
        });
      }

      console.error("SendPK SMS error:", {
        message: error.message,
        providerStatus: error.providerStatus,
        providerResponse: error.providerResponse,
      });

      return res.status(502).json({
        success: false,
        code: "SMS_SEND_FAILED",
        message: localize(req, "couldntSendSmsCode"),
      });
    }
  } catch (error) {
    console.error("Request phone OTP error:", error.message);

    return res.status(500).json({
      success: false,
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
      typeof req.body?.name === "string"
        ? req.body.name.trim().slice(0, 60)
        : "";

    if (!phone || !/^\d{6}$/.test(otp)) {
      return res.status(400).json({
        success: false,
        message: localize(req, "phoneAndCodeRequired"),
      });
    }

    const record = await phoneOtpModel.findOne({ phone });

    if (!record) {
      return res.status(401).json({
        success: false,
        code: "OTP_NOT_FOUND",
        message: localize(req, "incorrectOrExpiredCode"),
      });
    }

    if (record.expiresAt.getTime() <= Date.now()) {
      await phoneOtpModel.deleteOne({ _id: record._id });

      return res.status(401).json({
        success: false,
        code: "OTP_EXPIRED",
        message: localize(req, "incorrectOrExpiredCode"),
      });
    }

    if (record.attempts >= OTP_MAX_ATTEMPTS) {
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
        { $inc: { attempts: 1 } },
      );

      return res.status(401).json({
        success: false,
        code: "OTP_INCORRECT",
        message: localize(req, "incorrectOrExpiredCode"),
      });
    }

    // Atomic consumption prevents the same OTP from being used twice.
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
        // Handle simultaneous first-time verification attempts safely.
        if (error.code !== 11000) throw error;

        user = await userModel.findOne({ phone });

        if (!user) throw error;
      }
    }

    user.isVerified = true;
    user.isOnline = true;
    await user.save();

    if (isNewUser) {
      try {
        await Promise.resolve(
          createNotification({
            userId: user._id,
            title: "Welcome to Blood Donation",
            message:
              "Your account is ready. Find donors, post an emergency request, or register as a donor to help save lives.",
            link: "/(tabs)/home",
          }),
        );
      } catch (notificationError) {
        console.error(
          "Phone signup welcome notification error:",
          notificationError.message,
        );
      }
    }

    // Preserve your existing session architecture.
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
    console.error("Verify phone OTP error:", error.message);

    if (error.notConfigured) {
      return res.status(503).json({
        success: false,
        code: "OTP_NOT_CONFIGURED",
        message: "Phone verification is not configured on this server.",
      });
    }

    return res.status(500).json({
      success: false,
      message: localize(req, "couldntVerifyCode"),
    });
  }
};
