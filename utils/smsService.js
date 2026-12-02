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

function isConfigured() {
  const apiKey = process.env.SENDPK_API_KEY;
  const sender = process.env.SENDPK_SENDER;
  const templateId = process.env.SENDPK_TEMPLATE_ID;
  const hashSecret = process.env.OTP_HASH_SECRET;

  return Boolean(
    apiKey &&
    !apiKey.includes("YOUR_") &&
    sender &&
    !sender.includes("REPLACE_") &&
    templateId &&
    hashSecret &&
    !hashSecret.includes("YOUR_"),
  );
}

function configurationError() {
  const error = new Error(
    "SendPK is not configured. Check SENDPK_API_KEY, SENDPK_SENDER, SENDPK_TEMPLATE_ID and OTP_HASH_SECRET.",
  );
  error.notConfigured = true;
  return error;
}

async function sendOtp(phone, code) {
  if (!isConfigured()) {
    throw configurationError();
  }

  if (typeof phone !== "string" || typeof code !== "string") {
    throw new Error("Invalid SMS parameters.");
  }

  const apiUrl = process.env.SENDPK_API_URL || DEFAULT_API_URL;

  const params = new URLSearchParams({
    api_key: process.env.SENDPK_API_KEY,
    sender: process.env.SENDPK_SENDER,
    mobile: phone,
    template_id: process.env.SENDPK_TEMPLATE_ID,
    message: JSON.stringify({ code }),
  });

  let response;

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
  } catch (cause) {
    const error = new Error("Could not connect to SendPK.");
    error.cause = cause;
    error.providerUnavailable = true;
    throw error;
  }

  const responseText = (await response.text()).trim();

  if (!response.ok || !/^OK(?:\s|$)/i.test(responseText)) {
    const error = new Error("SendPK rejected the SMS request.");
    error.providerResponse = responseText.slice(0, 500);
    error.providerStatus = response.status;
    throw error;
  }

  const messageId = responseText.match(/\bID\s*:\s*([A-Za-z0-9_-]+)/i);

  return {
    accepted: true,
    messageId: messageId?.[1] || null,
    response: responseText,
  };
}

module.exports = {
  isConfigured,
  sendOtp,
};
