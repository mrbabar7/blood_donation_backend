// function isConfigured() {
//   return !!(
//     process.env.TWILIO_ACCOUNT_SID &&
//     process.env.TWILIO_AUTH_TOKEN &&
//     process.env.TWILIO_VERIFY_SERVICE_SID
//   );
// }

// function getClient() {
//   const twilio = require("twilio");
//   return twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
// }

// async function sendOtp(phone) {
//   if (!isConfigured()) {
//     const err = new Error(
//       "Phone sign-in isn't configured on this server yet — set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_VERIFY_SERVICE_SID in .env.",
//     );
//     err.notConfigured = true;
//     throw err;
//   }
//   const client = getClient();
//   return client.verify.v2
//     .services(process.env.TWILIO_VERIFY_SERVICE_SID)
//     .verifications.create({ to: phone, channel: "sms" });
// }

// async function checkOtp(phone, code) {
//   if (!isConfigured()) {
//     const err = new Error("Phone sign-in isn't configured on this server yet.");
//     err.notConfigured = true;
//     throw err;
//   }
//   const client = getClient();
//   const result = await client.verify.v2
//     .services(process.env.TWILIO_VERIFY_SERVICE_SID)
//     .verificationChecks.create({ to: phone, code });
//   return result.status === "approved";
// }

// module.exports = { isConfigured, sendOtp, checkOtp };

const DEFAULT_API_URL = "https://sendpk.com/api/sms.php";

function hasRealValue(value) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !value.includes("YOUR_") &&
    !value.includes("REPLACE_") &&
    !value.includes("__SET_ME__")
  );
}

function isConfigured() {
  return (
    hasRealValue(process.env.SENDPK_API_KEY) &&
    hasRealValue(process.env.SENDPK_SENDER) &&
    hasRealValue(process.env.SENDPK_TEMPLATE_ID)
  );
}

function isOtpHashConfigured() {
  const secret = process.env.OTP_HASH_SECRET;

  return (
    typeof secret === "string" &&
    secret.trim().length >= 32 &&
    !secret.includes("YOUR_") &&
    !secret.includes("REPLACE_") &&
    !secret.includes("__SET_ME__")
  );
}

function configurationError() {
  const error = new Error(
    "SendPK SMS credentials are not configured. Please contact support.",
  );

  error.notConfigured = true;
  error.code = "SMS_NOT_CONFIGURED";

  return error;
}

function classifyProviderError(responseText, status) {
  const text = String(responseText || "").toLowerCase();

  if (/balance|credit|insufficient|low balance/.test(text)) {
    return {
      code: "SMS_INSUFFICIENT_BALANCE",
      safeMessage:
        "The SMS could not be sent because the SMS account has insufficient balance.",
    };
  }

  if (
    /api.?key|unauthori[sz]ed|authentication|invalid credential|access denied/.test(
      text,
    )
  ) {
    return {
      code: "SMS_INVALID_CREDENTIALS",
      safeMessage: "SMS service authentication failed. Please contact support.",
    };
  }

  if (/sender|mask|brand/.test(text)) {
    return {
      code: "SMS_INVALID_SENDER",
      safeMessage:
        "The configured SMS sender was rejected. Please contact support.",
    };
  }

  if (/template|approval|approved/.test(text)) {
    return {
      code: "SMS_TEMPLATE_ERROR",
      safeMessage:
        "The SMS template was rejected. Please check its approval and configuration.",
    };
  }

  if (/mobile|phone|number|recipient/.test(text)) {
    return {
      code: "SMS_INVALID_RECIPIENT",
      safeMessage:
        "The recipient mobile number was rejected by the SMS provider.",
    };
  }

  return {
    code: "SMS_PROVIDER_REJECTED",
    safeMessage:
      status >= 500
        ? "The SMS provider is temporarily unavailable. Please try again later."
        : "The SMS provider could not accept this message. Please try again or contact support.",
  };
}

async function sendOtp(phone, code) {
  if (!isConfigured()) {
    throw configurationError();
  }

  if (
    typeof phone !== "string" ||
    !/^923\d{9}$/.test(phone) ||
    typeof code !== "string" ||
    !/^\d{6}$/.test(code)
  ) {
    const error = new Error("Invalid SMS parameters.");
    error.code = "SMS_INVALID_PARAMETERS";
    throw error;
  }

  const apiUrl = process.env.SENDPK_API_URL || DEFAULT_API_URL;

  const params = new URLSearchParams({
    api_key: process.env.SENDPK_API_KEY.trim(),
    sender: process.env.SENDPK_SENDER.trim(),
    mobile: phone,
    template_id: process.env.SENDPK_TEMPLATE_ID.trim(),
    message: JSON.stringify({ code }),
  });

  let response;
  let responseText = "";

  try {
    response = await fetch(apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "text/plain, application/json",
      },
      body: params.toString(),
      signal: AbortSignal.timeout(15000),
    });

    responseText = (await response.text()).trim();
  } catch (cause) {
    const error = new Error(
      "Could not connect to the SMS provider. Please check your internet connection or try again later.",
    );

    error.providerUnavailable = true;
    error.code = "SMS_PROVIDER_UNAVAILABLE";
    error.cause = cause;

    throw error;
  }

  // SendPK's documented success response starts with "OK".
  if (response.ok && /^OK(?:\s|$)/i.test(responseText)) {
    const messageId = responseText.match(/\bID\s*:\s*([A-Za-z0-9_-]+)/i);

    return {
      accepted: true,
      messageId: messageId?.[1] || null,
      response: responseText,
    };
  }

  const classification = classifyProviderError(responseText, response.status);

  const error = new Error(classification.safeMessage);

  error.code = classification.code;
  error.providerStatus = response.status;
  error.providerResponse = responseText.slice(0, 500);

  throw error;
}

module.exports = {
  isConfigured,
  isOtpHashConfigured,
  sendOtp,
};
