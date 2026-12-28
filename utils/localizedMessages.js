// Tiny message localizer for API responses that reach a user-facing alert in
// the mobile app. Scoped intentionally to the messages actually shown to the
// user (see sendBloodRequest.js) rather than translating every backend error
// string — most backend errors are logged/dev-facing, not shown as-is in the UI.
//
// The mobile app sends the current language on every request as the "X-Lang"
// header (see src/api/client.ts), so req.getLang(req) below just reads that.
const messages = {

  // Signup (controllers/authController/signUp.js)
  userAlreadyExists: {
    en: "User already exists",
    ur: "صارف پہلے سے موجود ہے",
  },
  passwordTooShort: {
    en: "Use at least 8 characters for your password.",
    ur: "پاس ورڈ کم از کم 8 حروف کا رکھیں۔",
  },
  passwordTooLong: {
    en: "Use at most 128 characters for your password.",
    ur: "پاس ورڈ زیادہ سے زیادہ 128 حروف کا رکھیں۔",
  },
  passwordRequired: {
    en: "Enter your password.",
    ur: "اپنا پاس ورڈ درج کریں۔",
  },
  currentPasswordWrong: {
    en: "That isn't your current password.",
    ur: "یہ آپ کا موجودہ پاس ورڈ نہیں ہے۔",
  },
  emailInvalid: {
    en: "Enter a full email address, like name@example.com.",
    ur: "مکمل ای میل ایڈریس درج کریں، جیسے name@example.com۔",
  },
  nameTooShort: {
    en: "Enter your name, with at least 2 characters.",
    ur: "اپنا نام درج کریں، کم از کم 2 حروف۔",
  },
  nameTooLong: {
    en: "Use at most 60 characters for your name.",
    ur: "نام زیادہ سے زیادہ 60 حروف کا رکھیں۔",
  },
  signupSuccessOtpSent: {
    en: "Signup Successful! OTP sent to your email.",
    ur: "سائن اپ کامیاب! آپ کی ای میل پر OTP بھیج دیا گیا ہے۔",
  },
  serverErrorSignup: {
    en: "Server error during signup",
    ur: "سائن اپ کے دوران سرور میں خرابی",
  },

  // Login (controllers/authController/logIn.js)
  emailNotFound: {
    en: "Email not found",
    ur: "ای میل نہیں ملی",
  },
  useGoogleToLogin: {
    en: "Please use 'Continue with Google' to log in.",
    ur: "لاگ ان کرنے کے لیے براہ کرم 'گوگل کے ساتھ جاری رکھیں' استعمال کریں۔",
  },
  emailNotVerifiedOtpSent: {
    en: "Email not verified. OTP sent.",
    ur: "ای میل کی تصدیق نہیں ہوئی۔ OTP بھیج دیا گیا ہے۔",
  },
  invalidPassword: {
    en: "Invalid Password",
    ur: "غلط پاس ورڈ",
  },
  loginSuccess: {
    en: "Login Successfully!",
    ur: "لاگ ان کامیاب!",
  },
  internalServerError: {
    en: "Internal Server Error",
    ur: "سرور میں اندرونی خرابی",
  },

  // OTP verify/resend (controllers/authController/otpVarify.js)
  userNotFound: {
    en: "User not found",
    ur: "صارف نہیں ملا",
  },
  tooManyCodeAttempts: {
    en: "Too many incorrect attempts. Please request a new code.",
    ur: "بہت زیادہ غلط کوششیں ہوئیں۔ براہ کرم نیا کوڈ منگوائیں۔",
  },
  emailAlreadyVerified: {
    en: "This email is already verified. Please sign in.",
    ur: "اس ای میل کی تصدیق ہو چکی ہے۔ براہ کرم سائن ان کریں۔",
  },
  accountVerifiedSuccess: {
    en: "Account verified successfully!",
    ur: "اکاؤنٹ کامیابی سے تصدیق ہو گیا!",
  },
  serverErrorVerification: {
    en: "Server error during verification",
    ur: "تصدیق کے دوران سرور میں خرابی",
  },
  newOtpSent: {
    en: "New OTP sent to your email",
    ur: "نیا OTP آپ کی ای میل پر بھیج دیا گیا",
  },
  serverErrorResend: {
    en: "Server error during resend",
    ur: "دوبارہ بھیجنے کے دوران سرور میں خرابی",
  },

  // Phone auth (controllers/authController/phoneAuthController.js)
  enterValidPhone: {
    en: "Enter a valid phone number, including country code (e.g. +923001234567).",
    ur: "ملکی کوڈ سمیت ایک درست فون نمبر درج کریں (مثلاً +923001234567)۔",
  },
  smsCodeSent: {
    en: "A verification code has been sent via SMS.",
    ur: "تصدیقی کوڈ SMS کے ذریعے بھیج دیا گیا ہے۔",
  },
  couldntSendSmsCode: {
    en: "Couldn't send the verification code. Please try again.",
    ur: "تصدیقی کوڈ نہیں بھیجا جا سکا۔ براہ کرم دوبارہ کوشش کریں۔",
  },
  phoneAndCodeRequired: {
    en: "Phone number and code are required.",
    ur: "فون نمبر اور کوڈ درکار ہیں۔",
  },
  incorrectOrExpiredCode: {
    en: "Incorrect or expired code.",
    ur: "غلط یا میعاد ختم کوڈ۔",
  },
  couldntVerifyCode: {
    en: "Couldn't verify the code. Please try again.",
    ur: "کوڈ کی تصدیق نہیں ہو سکی۔ براہ کرم دوبارہ کوشش کریں۔",
  },

  // Donor registration (controllers/donorController/registerAsDonor.js)
  alreadyRegisteredDonor: {
    en: "Already registered as a donor!",
    ur: "پہلے سے ہی عطیہ دہندہ کے طور پر رجسٹرڈ ہیں!",
  },
  donorProfileCreated: {
    en: "Donor profile created successfully",
    ur: "عطیہ دہندہ پروفائل کامیابی سے بن گئی",
  },
  errorRegisteringDonor: {
    en: "Error registering donor",
    ur: "عطیہ دہندہ رجسٹر کرنے میں خرابی",
  },

  // Update donor profile (controllers/donorController/updateDonorProfile.js)
  provinceNotListed: {
    en: "Choose a province from the list.",
    ur: "فہرست میں سے صوبہ منتخب کریں۔",
  },
  cityNotListed: {
    en: "Choose a city from the list of this province.",
    ur: "اس صوبے کی فہرست میں سے شہر منتخب کریں۔",
  },
  addressNotReadable: {
    en: "Enter the house, street, village or area. A map code or coordinates are not enough.",
    ur: "مکان، گلی، گاؤں یا علاقہ لکھیں۔ نقشے کا کوڈ یا کوآرڈینیٹس کافی نہیں۔",
  },
  fullNameNeeded: {
    en: "Enter the full name.",
    ur: "پورا نام لکھیں۔",
  },
  phoneNotValid: {
    en: "Enter a valid phone number.",
    ur: "درست فون نمبر لکھیں۔",
  },
  bloodGroupNotListed: {
    en: "Choose a blood group from the list.",
    ur: "فہرست میں سے بلڈ گروپ منتخب کریں۔",
  },
  donorProfileNotFound: {
    en: "Donor profile not found",
    ur: "عطیہ دہندہ پروفائل نہیں ملی",
  },
  availabilityLockedCommitted: {
    en: "You can't turn off availability while you are committed to a request. Finish or cancel that request first.",
    ur: "جب آپ کسی درخواست کے لیے پابند ہوں تو دستیابی بند نہیں کر سکتے۔ پہلے وہ درخواست مکمل یا منسوخ کریں۔",
  },
  accountDeleteCommitted: {
    // Owner wording (N-9). The Urdu line needs a native reader's review (N-7).
    en: "You can't delete your account while you are part of an active blood-request commitment. Complete or resolve that commitment first.",
    ur: "جب تک آپ خون کی کسی فعال درخواست کے پابند ہیں، آپ اپنا اکاؤنٹ حذف نہیں کر سکتے۔ پہلے اسے مکمل یا حل کریں۔",
  },
  accountDeletePatientOnBoard: {
    en: "You can't delete your account while the patient is in the ambulance. You can delete it once the trip has ended.",
    ur: "جب تک مریض ایمبولینس میں ہے، آپ اپنا اکاؤنٹ حذف نہیں کر سکتے۔ سفر ختم ہونے کے بعد آپ اسے حذف کر سکتے ہیں۔",
  },
  accountDeleteDriving: {
    en: "You can't delete your account while you are the driver of an ambulance trip. Finish the trip first, or ask your dispatcher to assign another driver.",
    ur: "جب تک آپ کسی ایمبولینس کے سفر کے ڈرائیور ہیں، آپ اپنا اکاؤنٹ حذف نہیں کر سکتے۔ پہلے سفر مکمل کریں، یا ڈسپیچر سے کہیں کہ دوسرا ڈرائیور مقرر کرے۔",
  },
  donorProfileDeleteCommitted: {
    en: "You can't delete your donor profile while you are part of an active blood-request commitment. Complete or resolve that commitment first.",
    ur: "جب تک آپ خون کی کسی فعال درخواست کے پابند ہیں، آپ اپنا عطیہ دہندہ پروفائل حذف نہیں کر سکتے۔ پہلے اسے مکمل یا حل کریں۔",
  },
  availabilityLocked90Days: {
    en: "Action Blocked: You cannot toggle availability during your post-donation recovery period.",
    ur: "کارروائی روک دی گئی: آپ اپنے عطیہ کے بعد کی بحالی کی مدت کے دوران دستیابی تبدیل نہیں کر سکتے۔",
  },
  profileUpdatedSuccess: {
    en: "Profile updated successfully",
    ur: "پروفائل کامیابی سے اپڈیٹ ہو گئی",
  },
};

// Reads the app's language selection off the request. Defaults to English
// for older app builds or any client that doesn't send the header.
function getLang(req) {
  const header = (req.headers["x-lang"] || req.headers["X-Lang"] || "").toString().toLowerCase();
  return header === "ur" ? "ur" : "en";
}

function localize(req, key) {
  const lang = getLang(req);
  return messages[key]?.[lang] ?? messages[key]?.en ?? key;
}

module.exports = { localize, getLang };
