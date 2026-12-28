// Notification preferences (Profile > Notification preferences).
//
// Categories a caller can tag a notification with. Anything untagged (or
// tagged "critical" / "system") is always delivered — that keeps every existing
// call site behaving exactly as before until it opts in to a category.
const CATEGORY_TO_PREF = {
  requests: "newRequests",
  status: "statusChanges",
  chat: "chatMessages",
  calls: "incomingCalls",
  eligibility: "eligibilityReminders",
};

const DEFAULT_PREFS = {
  newRequests: true,
  statusChanges: true,
  chatMessages: true,
  incomingCalls: true,
  eligibilityReminders: true,
  // Not categories: how chat behaves for this person (services/chat/hub.js).
  messagePreviews: true,
  onlineStatus: true,
  // The main push switch. Read it through pushEnabled below: donors keep it on their donor profile.
  pushEnabled: true,
};
const readPrefs = (user) => ({ ...DEFAULT_PREFS, ...((user && user.notificationPrefs && (user.notificationPrefs.toObject ? user.notificationPrefs.toObject() : user.notificationPrefs)) || {}) });
// { inApp, push } for one notification.
//  - category off            -> nothing at all
//  - anything else           -> in-app + push, at any time of day
const decide = (user, category, critical = false) => {
  if (critical || !category || !CATEGORY_TO_PREF[category]) return { inApp: true, push: true };
  if (readPrefs(user)[CATEGORY_TO_PREF[category]] === false) return { inApp: false, push: false };
  return { inApp: true, push: true };
};

const chatPushAllowed = (user) => decide(user, "chat").push;
// Incoming-call PUSH (the app-closed ring). The live socket ring is unaffected.
const callPushAllowed = (user) => readPrefs(user).incomingCalls !== false;

// The main push switch of an account. A donor's is on the donor profile, where Admin sees and
// changes it too; everyone else's is on the account. In-app notifications are not affected.
const pushEnabled = (user, donor) => (donor ? donor.pushNotificationsEnabled !== false : readPrefs(user).pushEnabled !== false);

module.exports = { DEFAULT_PREFS, readPrefs, decide, chatPushAllowed, callPushAllowed, pushEnabled, CATEGORY_TO_PREF };
