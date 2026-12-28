const userModel = require("../../models/userMode");

/**
 * Forgets the push tokens of the phone that is signing out. The app sends the tokens it
 * registered; each is removed only while it is still the account's, so signing out on one
 * phone never silences another. Older apps send none and nothing changes. Calls stop ringing
 * there too: their tokens belong to the session that ends (services/callDevices.js).
 */
const releasePushTokens = async (userId, { pushToken, expoPushToken } = {}) => {
  const sent = { fcmToken: pushToken, expoPushToken };
  for (const [field, token] of Object.entries(sent)) {
    if (typeof token === "string" && token) await userModel.updateOne({ _id: userId, [field]: token }, { $set: { [field]: null } });
  }
};

module.exports = releasePushTokens;
