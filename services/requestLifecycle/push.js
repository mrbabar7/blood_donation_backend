// Best-effort Push for request notifications (D-55: a failed Push never changes
// a state and never loses the In-App record). Uses the app's existing push channel
// and the recipient's notification preferences. The payload holds
// identifiers only.
const { pushEnabled } = require("../../utils/notificationPrefs");

function createPush({ loadUser, loadDonorPrefs, decide, sendPushNotification, emitToUser } = {}) {
  const deps = () => ({
    loadUser: loadUser || ((id) => require("../../models/userMode").findById(id).select("fcmToken pushToken notificationPrefs").lean()),
    loadDonorPrefs:
      loadDonorPrefs || ((id) => require("../../models/formModel").Donor.findOne({ userId: id }).select("pushNotificationsEnabled").lean()),
    decide: decide || require("../../utils/notificationPrefs").decide,
    send: sendPushNotification || require("../socketService").sendPushNotification,
    emit: emitToUser || require("../socketService").emitToUser,
  });

  /** Live In-App update over the socket (never throws). */
  function emitInApp(userId, payload) {
    try {
      deps().emit(userId, "new_notification_received", payload);
    } catch (_) {
      /* best effort */
    }
  }

  async function pushTo(userId, { title, message, category, data }) {
    try {
      const d = deps();
      const user = await d.loadUser(userId);
      if (!user) return false;
      const verdict = d.decide(user, category, false);
      const donor = await d.loadDonorPrefs(userId);
      const allowed = pushEnabled(user, donor);
      const token = user.fcmToken || user.pushToken;
      if (!token || !allowed || !verdict.push) return false;
      await d.send(token, title, message, data);
      return true;
    } catch (_) {
      return false;
    }
  }
  return { pushTo, emitInApp };
}

module.exports = { createPush };
