const userModel = require("../../models/userMode"); // Adjust path if model name is userModel or userMode
const { Donor } = require("../../models/formModel");
const bcrypt = require("bcryptjs");
const { revokeAllForUser, purgeUserSessions } = require("../../utils/sessionService");

// Import your existing email service and template
const { sendingEmail } = require("../../email-sender/emailService");
const { APP_NAME } = require("../../email-sender/brand");
const {
  renderOtpEmail,
} = require("../../email-sender/otpVerificationEmailTemplate");
const { langFor, sendTemplate } = require("../../email-sender/mailer");
const { createNotification } = require("../notificationController");
const { resolveImageField, ImageUploadError } = require("../../utils/imageUpload");
const smsService = require("../../utils/smsService");
const { deriveAuthProvider, canChangePassword, linkedProviders } = require("../../utils/authProvider");

// Same shape check as phone sign-in (authController/phoneAuthController.js);
// real validation happens on Twilio's side. Spaces/dashes are stripped so the
// stored number matches what phone sign-in looks up.
const normalizePhone = (v) => String(v || "").replace(/[\s-]/g, "");
const isValidPhone = (v) => /^\+?[1-9]\d{7,14}$/.test(v);

/**
 * 1. GET USER PROFILE
 */
exports.getUserProfile = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    // Password hash is read only to derive eligibility; it is never returned.
    const user = await userModel.findById(userId).select("-emailChangeOtp");

    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }

    const donorProfile = await Donor.findOne({ userId });

    // Pin the sign-in method for accounts that predate the field (idempotent;
    // only writes when it is still missing).
    const authProvider = deriveAuthProvider(user);
    if (!user.authProvider) {
      userModel
        .updateOne({ _id: user._id, authProvider: null }, { $set: { authProvider } })
        .catch((e) => console.error("authProvider pin failed:", e.message));
    }

    return res.status(200).json({
      success: true,
      user: {
        id: user._id,
        fullName: user.fullName || user.name,
        email: user.email,
        phone: user.phone || "",
        profilePicture: user.profilePicture || "",
        isDonor: !!donorProfile,
        authProvider,
        canChangePassword: canChangePassword(user),
        linkedProviders: linkedProviders(user),
      },
    });
  } catch (error) {
    console.error("Get Profile Error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error fetching profile." });
  }
};

/**
 * 2. UPDATE PERSONAL INFO (Name, Phone)
 */
exports.updatePersonalInfo = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { fullName, phone } = req.body;

    if (!fullName) {
      return res
        .status(400)
        .json({ success: false, message: "Full Name is required." });
    }

    // The mobile number is identity data: it can only be CHANGED through the
    // verified flow (POST /user/request-phone-change + /verify-phone-change).
    // This endpoint now only accepts the number the account already has, so
    // older clients that echo it back keep working. Clearing it stays allowed
    // for accounts that don't sign in with it.
    const update = { fullName, name: fullName };
    let unsetPhone = false;
    if (typeof phone === "string") {
      const requested = normalizePhone(phone);
      const current = await userModel
        .findById(userId)
        .select("phone authProvider password googleId")
        .lean();
      if (!current) {
        return res.status(404).json({ success: false, message: "User not found." });
      }
      const currentPhone = normalizePhone(current.phone);
      if (requested !== currentPhone) {
        if (requested) {
          return res.status(400).json({
            success: false,
            code: "PHONE_VERIFICATION_REQUIRED",
            message: "Changing your mobile number requires verifying the new number with a code.",
          });
        }
        if (deriveAuthProvider(current) === "phone") {
          return res.status(400).json({
            success: false,
            code: "PHONE_REQUIRED_FOR_LOGIN",
            message: "This number is how you sign in, so it can't be removed.",
          });
        }
        unsetPhone = true;
      }
    }

    const updateOperation = unsetPhone
      ? { $set: update, $unset: { phone: "" } }
      : update;

    const updatedUser = await userModel
      .findByIdAndUpdate(userId, updateOperation, { new: true })
      .select("-password -emailChangeOtp");

    // Sync in Donor document if exists (Donor's name field is `fullName`,
    // not `name` — was previously written as `name`, which the Donor schema
    // doesn't have, so it never actually reached the donor listing).
    await Donor.findOneAndUpdate({ userId }, { fullName });

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully.",
      user: {
        id: updatedUser._id,
        fullName: updatedUser.fullName || updatedUser.name,
        email: updatedUser.email,
        phone: updatedUser.phone || "",
        profilePicture: updatedUser.profilePicture || "",
      },
    });
  } catch (error) {
    console.error("Update Profile Error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error updating profile." });
  }
};

/**
 * 2b. UPDATE PROFILE PICTURE
 * Body: { image: "data:image/jpeg;base64,..." } (or "" to remove it).
 * Uploads to Firebase Storage (see utils/imageUpload.js) and deletes the
 * previous picture, exactly like the org-registration photo fields do.
 */
exports.updateProfilePicture = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { image } = req.body;

    const existing = await userModel.findById(userId).select("profilePicture");
    if (!existing) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const resolvedImage = await resolveImageField(image, existing.profilePicture, "profile");
    if (resolvedImage === undefined) {
      return res.status(400).json({ success: false, message: "No image provided." });
    }

    const updatedUser = await userModel
      .findByIdAndUpdate(userId, { profilePicture: resolvedImage }, { new: true })
      .select("-password -emailChangeOtp");

    return res.status(200).json({
      success: true,
      message: "Profile picture updated successfully.",
      user: { id: updatedUser._id, profilePicture: updatedUser.profilePicture || "" },
    });
  } catch (error) {
    if (error instanceof ImageUploadError) {
      return res.status(error.status || 400).json({ success: false, message: error.message });
    }
    console.error("Update Profile Picture Error:", error);
    return res.status(500).json({ success: false, message: "Server error updating profile picture." });
  }
};

/**
 * 3. UPDATE PASSWORD
 */
exports.changePassword = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { currentPassword, newPassword } = req.body;

    // Eligibility is decided here, on the server, from the stored account -
    // hiding the fields in the app is not a security control.
    const user = await userModel.findById(userId);
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }
    if (!canChangePassword(user)) {
      return res.status(403).json({
        success: false,
        code: "PASSWORD_CHANGE_NOT_ALLOWED",
        message: "Your account doesn't use a password, so there is nothing to change.",
      });
    }

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: "Both current and new passwords are required.",
      });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        message: "New password must be at least 6 characters long.",
      });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({
        success: false,
        field: "currentPassword",
        message: "Incorrect current password.",
      });
    }

    const salt = await bcrypt.genSalt(10);
    user.password = await bcrypt.hash(newPassword, salt);
    await user.save();

    // Security event: every OTHER device is signed out; this one stays signed in.
    await revokeAllForUser(user._id, "password_changed", req.sessionId || null, { clearLegacy: false });

    sendTemplate(user.email, "passwordChanged", { name: user.name, via: "change", when: new Date() }, langFor(user, req));
    createNotification({
      userId: user._id,
      title: "Password changed",
      message: "Your password was changed and your other devices were signed out. If this wasn't you, reset your password right away and contact support.",
      link: "/(tabs)/profile",
      critical: true,
      emailCopy: false,
    });

    return res.status(200).json({
      success: true,
      message: "Password updated successfully.",
    });
  } catch (error) {
    console.error("Change Password Error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error updating password." });
  }
};

/**
 * 3b. REQUEST PHONE CHANGE / ADD (STEP 1)
 * Sends an SMS code to the NEW number via the same Twilio Verify service used
 * for phone sign-in. Nothing is stored on the account here: Twilio holds the
 * code, and the current number stays active until verifyPhoneChange succeeds.
 * Cancelling or abandoning the attempt therefore needs no clean-up.
 */
exports.requestPhoneChange = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const phone = normalizePhone(req.body && req.body.phone);

    if (!isValidPhone(phone)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PHONE",
        message: "Please enter a valid mobile number with country code.",
      });
    }

    const user = await userModel.findById(userId).select("phone");
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }
    if (normalizePhone(user.phone) === phone) {
      return res.status(400).json({
        success: false,
        code: "PHONE_UNCHANGED",
        message: "That is already your mobile number.",
      });
    }

    const taken = await userModel.findOne({ phone, _id: { $ne: userId } }).select("_id").lean();
    if (taken) {
      return res.status(400).json({
        success: false,
        code: "PHONE_TAKEN",
        message: "This phone number is already registered to another account.",
      });
    }

    await smsService.sendOtp(phone);
    return res.status(200).json({
      success: true,
      message: "A verification code has been sent by SMS to the new number.",
    });
  } catch (error) {
    if (error && error.notConfigured) {
      return res.status(501).json({ success: false, message: error.message });
    }
    if (error && error.status === 400) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PHONE",
        message: "That mobile number can't receive a code. Please check it and try again.",
      });
    }
    console.error("Request Phone Change Error:", error && error.message);
    return res.status(500).json({
      success: false,
      message: "Couldn't send the verification code. Please try again shortly.",
    });
  }
};

/**
 * 3c. VERIFY PHONE CHANGE / ADD (STEP 2)
 * Body: { phone, otp }. The new number is written to the account ONLY after
 * Twilio approves this exact (phone, code) pair; any failure leaves the
 * existing number untouched.
 */
exports.verifyPhoneChange = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const phone = normalizePhone(req.body && req.body.phone);
    const otp = String((req.body && req.body.otp) || "").trim();

    if (!isValidPhone(phone) || !otp) {
      return res.status(400).json({
        success: false,
        message: "Mobile number and verification code are required.",
      });
    }

    let approved = false;
    try {
      approved = await smsService.checkOtp(phone, otp);
    } catch (checkError) {
      if (checkError && checkError.notConfigured) {
        return res.status(501).json({ success: false, message: checkError.message });
      }
      // Twilio answers 404 when the verification has expired / was already
      // used / was never started, and 429 once the attempt limit is hit.
      if (checkError && checkError.status === 404) {
        return res.status(400).json({
          success: false,
          code: "CODE_EXPIRED",
          message: "This code has expired. Please request a new one.",
        });
      }
      if (checkError && checkError.status === 429) {
        return res.status(429).json({
          success: false,
          code: "TOO_MANY_ATTEMPTS",
          message: "Too many attempts. Please request a new code.",
        });
      }
      throw checkError;
    }

    if (!approved) {
      return res.status(400).json({
        success: false,
        code: "CODE_INVALID",
        message: "Incorrect or expired code. Please try again.",
      });
    }

    // Re-check uniqueness right before committing (someone may have claimed
    // this number between the request and now).
    const taken = await userModel.findOne({ phone, _id: { $ne: userId } }).select("_id").lean();
    if (taken) {
      return res.status(400).json({
        success: false,
        code: "PHONE_TAKEN",
        message: "This phone number was just registered to another account.",
      });
    }

    const user = await userModel.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }
    user.phone = phone;
    await user.save();

    await Donor.findOneAndUpdate({ userId }, { mobileNumber: phone });

    createNotification({
      userId: user._id,
      title: "Mobile number updated",
      message: `Your account mobile number is now ${phone}. If this wasn't you, contact support immediately.`,
      link: "/(tabs)/profile",
      critical: true,
      emailCopy: false,
    });

    return res.status(200).json({
      success: true,
      message: "Mobile number updated successfully.",
      phone,
    });
  } catch (error) {
    if (error && error.code === 11000) {
      return res.status(400).json({
        success: false,
        code: "PHONE_TAKEN",
        message: "This phone number was just registered to another account.",
      });
    }
    console.error("Verify Phone Change Error:", error && error.message);
    return res.status(500).json({
      success: false,
      message: "Server error verifying mobile number.",
    });
  }
};

/**
 * 4. REQUEST EMAIL CHANGE (STEP 1)
 * Also serves "Add email" for phone-only accounts (user.email is empty).
 */
exports.requestEmailChange = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { newEmail } = req.body;

    if (!newEmail) {
      return res
        .status(400)
        .json({ success: false, message: "New email address is required." });
    }

    const formattedEmail = newEmail.trim().toLowerCase();

    // Basic format check so we never generate/send an OTP for something
    // that isn't a valid email address in the first place.
    const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!EMAIL_REGEX.test(formattedEmail)) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid email address.",
      });
    }

    // Check if new email is already in use
    const existingUser = await userModel.findOne({ email: formattedEmail });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: "This email address is already registered to another account.",
      });
    }

    const user = await userModel.findById(userId);
    if (user.email === formattedEmail) {
      return res.status(400).json({
        success: false,
        message: "New email cannot be identical to your current email.",
      });
    }

    // Generate 6-digit OTP (5-min expiration)
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const expires = new Date(Date.now() + 5 * 60 * 1000);

    // Send BEFORE persisting: if the mail server rejects/fails, the account
    // is left exactly as it was (no dangling pendingEmail/OTP the user could
    // otherwise get stuck behind with no way to retry from a clean state).
    const userName = user.fullName || user.name || "User";
    const { subject, html: htmlContent } = renderOtpEmail({
      purpose: "emailChange",
      name: userName,
      code: otp,
      lang: langFor(user, req),
    });

    try {
      await sendingEmail(formattedEmail, subject, htmlContent);
    } catch (sendError) {
      console.error("Request Email Change - Send Failed:", sendError);
      return res.status(502).json({
        success: false,
        message:
          "Couldn't send the verification code to that address. Please check it and try again.",
      });
    }

    user.pendingEmail = formattedEmail;
    user.emailChangeOtp = otp;
    user.emailChangeOtpExpires = expires;
    await user.save();

    return res.status(200).json({
      success: true,
      message: `A 6-digit verification code has been sent to ${formattedEmail}.`,
    });
  } catch (error) {
    console.error("Request Email Change Error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error initiating email change.",
    });
  }
};

/**
 * 5. RESEND EMAIL CHANGE OTP (OPTIONAL STEP)
 */
exports.resendEmailChangeOtp = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const user = await userModel.findById(userId);

    if (!user || !user.pendingEmail) {
      return res.status(400).json({
        success: false,
        message: "No pending email change request found.",
      });
    }

    const newOtp = Math.floor(100000 + Math.random() * 900000).toString();
    const userName = user.fullName || user.name || "User";
    const { subject, html: htmlContent } = renderOtpEmail({
      purpose: "emailChange",
      name: userName,
      code: newOtp,
      lang: langFor(user, req),
    });

    try {
      await sendingEmail(user.pendingEmail, subject, htmlContent);
    } catch (sendError) {
      console.error("Resend Email Change OTP - Send Failed:", sendError);
      // Previous OTP (if still unexpired) stays valid since we haven't
      // overwritten it yet.
      return res.status(502).json({
        success: false,
        message: "Couldn't resend the verification code. Please try again shortly.",
      });
    }

    user.emailChangeOtp = newOtp;
    user.emailChangeOtpExpires = new Date(Date.now() + 5 * 60 * 1000);
    await user.save();

    return res.status(200).json({
      success: true,
      message: "A new OTP code has been sent to your new email address.",
    });
  } catch (error) {
    console.error("Resend Email Change OTP Error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error resending OTP." });
  }
};

/**
 * 6. VERIFY EMAIL CHANGE OTP (STEP 2)
 */
exports.verifyEmailChange = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { otp } = req.body;

    if (!otp) {
      return res
        .status(400)
        .json({ success: false, message: "Verification OTP is required." });
    }

    const user = await userModel.findById(userId);
    if (!user || !user.pendingEmail || !user.emailChangeOtp) {
      return res.status(400).json({
        success: false,
        message: "No pending email change request found. Please request again.",
      });
    }

    if (new Date() > user.emailChangeOtpExpires) {
      user.pendingEmail = undefined;
      user.emailChangeOtp = undefined;
      user.emailChangeOtpExpires = undefined;
      await user.save();

      return res.status(400).json({
        success: false,
        message: "OTP has expired. Please request a new email change.",
      });
    }

    if (user.emailChangeOtp !== otp.trim()) {
      return res.status(400).json({
        success: false,
        message: "Invalid OTP code provided. Please try again.",
      });
    }

    const updatedEmail = user.pendingEmail;
    const previousEmail = user.email;

    // Re-check uniqueness right before committing: someone else could have
    // registered/claimed this exact address in the window between the
    // original request and this verification.
    const stillAvailable = await userModel.findOne({
      email: updatedEmail,
      _id: { $ne: userId },
    });
    if (stillAvailable) {
      user.pendingEmail = undefined;
      user.emailChangeOtp = undefined;
      user.emailChangeOtpExpires = undefined;
      await user.save();

      return res.status(400).json({
        success: false,
        message:
          "This email address was just taken by another account. Please request the change again with a different address.",
      });
    }

    user.email = updatedEmail;
    user.pendingEmail = undefined;
    user.emailChangeOtp = undefined;
    user.emailChangeOtpExpires = undefined;
    await user.save();

    // Sync email in Donor record if present
    await Donor.findOneAndUpdate({ userId }, { email: updatedEmail });

    // Security alert to the OLD address + confirmation to the NEW one.
    const emailLang = langFor(user, req);
    sendTemplate(previousEmail, "emailChangedOld", { name: user.name, newEmail: updatedEmail, when: new Date() }, emailLang);
    sendTemplate(updatedEmail, "emailChangedNew", { name: user.name }, emailLang);
    createNotification({
      userId: user._id,
      title: "Email address updated",
      message: `Your account email is now ${updatedEmail}. If this wasn't you, contact support immediately.`,
      link: "/(tabs)/profile",
      critical: true,
      emailCopy: false,
    });

    return res.status(200).json({
      success: true,
      message: "Email address updated successfully.",
      newEmail: updatedEmail,
    });
  } catch (error) {
    console.error("Verify Email Change Error:", error);
    if (error && error.code === 11000) {
      return res.status(400).json({
        success: false,
        message:
          "This email address was just taken by another account. Please request the change again with a different address.",
      });
    }
    return res.status(500).json({
      success: false,
      message: "Server error verifying email change.",
    });
  }
};

/**
 * 7. DELETE ACCOUNT
 */
exports.deleteAccount = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { password } = req.body;

    if (!password) {
      return res.status(400).json({
        success: false,
        message: "Password verification is required to delete account.",
      });
    }

    const user = await userModel.findById(userId);
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({
        success: false,
        message: "Incorrect password. Account deletion aborted.",
      });
    }

    // New Request Lifecycle (RL-51, Q-LOCK-6): refused while committed; otherwise
    // the user's open cards end as Account Closed.
    const { closeAccountForUser } = require("../requestLifecycleController");
    const closure = await closeAccountForUser(userId);
    if (!closure.ok) {
      const { localize } = require("../../utils/localizedMessages");
      return res.status(409).json({
        success: false,
        code: "ACCOUNT_COMMITTED",
        cardId: closure.cardId || null,
        message: localize(req, "accountDeleteCommitted"),
      });
    }

    // Cascade Delete Donor Record
    await Donor.findOneAndDelete({ userId });

    // Applications are withdrawn, team memberships end, and blood bank requests close.
    await require("../../services/organizations/applications").closeForAccount(userId);

    // Delete User
    await userModel.findByIdAndDelete(userId);
    await purgeUserSessions(userId);

    sendTemplate(user.email, "accountDeleted", { name: user.name, when: new Date() }, langFor(user, req));

    return res.status(200).json({
      success: true,
      message: "Your account and donor profile have been permanently deleted.",
    });
  } catch (error) {
    console.error("Delete Account Error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error deleting account." });
  }
};
