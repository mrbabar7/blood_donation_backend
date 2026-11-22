// Authoritative sign-in-method helpers for Account Settings.
//
// `User.authProvider` ("google" | "manual" | "phone") is written server-side
// when the account is created (config/passport.js, signUp.js,
// phoneAuthController.js). It is NEVER read from a request body, and no
// endpoint lets a client set it.
//
// Accounts created before the field existed have no value, so it is derived
// from what the account actually holds, in this order:
//   password hash present -> "manual"   (also covers a manual account that later
//                                         linked Google: it still has a password)
//   googleId present      -> "google"
//   phone present         -> "phone"
//   otherwise             -> "manual"
// scripts/backfillAuthProvider.js persists the derived value for old accounts.

const PROVIDERS = ["google", "manual", "phone"];

function deriveAuthProvider(user) {
  if (!user) return null;
  if (PROVIDERS.includes(user.authProvider)) return user.authProvider;
  if (user.password) return "manual";
  if (user.googleId) return "google";
  if (user.phone) return "phone";
  return "manual";
}

// Only accounts that signed up with email + password manage a password here.
// Google and phone accounts have no app password to change; hiding the fields
// in the UI is not enough, so changePassword enforces this too.
function canChangePassword(user) {
  return deriveAuthProvider(user) === "manual" && !!(user && user.password);
}

// Every method that can currently sign this account in (informational).
function linkedProviders(user) {
  const out = [];
  if (!user) return out;
  if (user.password) out.push("manual");
  if (user.googleId) out.push("google");
  if (user.phone) out.push("phone");
  return out;
}

module.exports = { PROVIDERS, deriveAuthProvider, canChangePassword, linkedProviders };
