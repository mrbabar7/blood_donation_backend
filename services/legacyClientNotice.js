// Update-required notice for app builds that cannot authenticate the live
// connection (security fix P-1, December 2026).
//
// Since the real-time server now rejects unauthenticated sockets, builds
// released before the fix lose live Chat and Calling. Those builds already
// show the in-app announcement popup (GET /announcements/active) on launch and
// on foreground, so the server adds ONE built-in announcement for them. It is
// not stored in the database and is never sent to builds that authenticate:
// those send the `X-Client-Realtime` header on every API request.
//
// Turn it off with REALTIME_UPDATE_NOTICE=off once old builds are retired.

const CLIENT_REALTIME_HEADER = "x-client-realtime";
const NOTICE_ID = "realtime-auth-update-required-2026-12";
// Bump when the copy changes so people who closed an older version see it again.
const NOTICE_VERSION = 20261220;

const isEnabled = (env = process.env) => String(env.REALTIME_UPDATE_NOTICE || "on").toLowerCase() !== "off";

// New builds send `X-Client-Realtime: auth-v1` (any non-empty value counts).
const isLegacyClient = (headers = {}) => !String(headers[CLIENT_REALTIME_HEADER] || "").trim();

const storeUrlFor = (userAgent, settings = {}) => {
  const ua = String(userAgent || "");
  if (/okhttp|android/i.test(ua)) return settings.playStoreUrl || "";
  if (/darwin|cfnetwork|iphone|ipad|ios/i.test(ua)) return settings.appStoreUrl || "";
  return "";
};

const buildNotice = ({ userAgent, settings } = {}) => {
  const url = storeUrlFor(userAgent, settings);
  return {
    _id: NOTICE_ID,
    title: "Update required for Chat and Calls",
    description:
      "We have improved the security of Chat and Calls. Please update the app to the latest version to keep sending live messages and making calls. Everything else in the app keeps working.",
    imageUrl: "",
    icon: "🔒",
    gradientFrom: "#DC2626",
    gradientTo: "#7F1D1D",
    actionType: url ? "link" : "none",
    actionTarget: url,
    actionText: url ? "Update now" : "",
    audience: "all",
    priority: 1000,
    displayFrequency: "once_per_day",
    dismissible: true,
    version: NOTICE_VERSION,
  };
};

module.exports = {
  CLIENT_REALTIME_HEADER,
  NOTICE_ID,
  isEnabled,
  isLegacyClient,
  storeUrlFor,
  buildNotice,
};
