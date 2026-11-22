// Describes every email the platform can send, for the dashboard's Template manager:
// what it is, when it is sent, which {placeholders} it understands, and sample data for previews.
const { LOCKED_BODY } = require("./customTemplates");

const T = (key, label, group, description, vars, sample, audience = "customer") => ({
  key, label, group, description, audience,
  vars, // [{ name, hint }]
  sample,
  lockedBody: LOCKED_BODY.has(key),
});
const v = (name, hint) => ({ name, hint });

const TEMPLATE_REGISTRY = [
  T("otp", "Verification / reset code", "Account & security", "Sent with the 6-digit code for sign-up, resend, password reset and email change.", [v("name", "Customer name"), v("code", "The one-time code"), v("minutes", "Minutes until it expires")], { name: "Ayesha Khan", code: "482 913", minutes: 5, purpose: "verify" }),
  T("welcome", "Welcome", "Account & security", "Sent once a customer verifies their email.", [v("name", "Customer name")], { name: "Ayesha Khan" }),
  T("passwordChanged", "Password changed", "Account & security", "Security notice after a password change or reset.", [v("name", "Customer name"), v("when", "Date and time")], { name: "Ayesha Khan", via: "change", when: new Date() }),
  T("loginAlert", "New sign-in alert", "Account & security", "Security notice when someone signs in.", [v("name", "Customer name"), v("device", "Device"), v("ip", "IP address"), v("when", "Date and time")], { name: "Ayesha Khan", method: "password", device: "Chrome · Windows", ip: "203.0.113.7", when: new Date() }),
  T("emailChangedOld", "Email changed (old address)", "Account & security", "Warns the previous address that the account email changed.", [v("name", "Customer name"), v("newEmail", "New email address"), v("when", "Date and time")], { name: "Ayesha Khan", newEmail: "new@example.com", when: new Date() }),
  T("emailChangedNew", "Email changed (new address)", "Account & security", "Confirms the new address is now on the account.", [v("name", "Customer name")], { name: "Ayesha Khan" }),
  T("accountDeleted", "Account deleted", "Account & security", "Confirmation that an account was deleted.", [v("name", "Customer name"), v("when", "Date and time")], { name: "Ayesha Khan", when: new Date() }),
  T("donorRegistered", "Donor profile created", "Donors & requests", "Sent when a customer registers as a donor.", [v("name", "Customer name"), v("bloodType", "Blood group"), v("city", "City")], { name: "Ayesha Khan", bloodType: "O+", city: "Lahore" }),
  T("donorRemoved", "Donor profile removed", "Donors & requests", "Sent when a donor profile is removed.", [v("name", "Customer name")], { name: "Ayesha Khan" }),
  T("requestPosted", "Blood request sent", "Donors & requests", "Confirmation to the seeker that a request is live.", [v("name", "Seeker name"), v("bloodType", "Blood group"), v("city", "City"), v("hospital", "Hospital"), v("units", "Units"), v("notified", "Donors notified")], { name: "Ayesha Khan", bloodType: "B+", city: "Karachi", hospital: "City Hospital", units: 2, notified: 14, mode: "emergency" }),
  T("activity", "Activity update", "Donors & requests", "One layout used for request, donation, reminder and reservation updates (the title and message come from the event).", [v("name", "Customer name"), v("title", "Event title"), v("message", "Event message")], { name: "Ayesha Khan", type: "request_accepted", title: "A donor accepted your request", message: "Bilal accepted your request for O+ blood." }),
  T("contactAck", "Contact form received", "Support", "Automatic acknowledgement of the in-app contact form.", [v("name", "Customer name"), v("reference", "Reference number"), v("subject", "Subject")], { name: "Ayesha Khan", reference: "BD-48213", subject: "Question about donating" }),
  T("supportReply", "Support reply", "Support", "Sent when an agent replies in live support.", [v("name", "Customer name"), v("agent", "Agent name"), v("text", "The reply")], { name: "Ayesha Khan", agent: "Sara", text: "Thanks for reaching out — we've updated your profile." }),
  T("supportResolved", "Support resolved", "Support", "Sent when a support conversation is marked resolved.", [v("name", "Customer name")], { name: "Ayesha Khan" }),
  T("reviewApproved", "Review approved", "Reviews & community", "Sent when a review is approved and published.", [v("name", "Customer name"), v("rating", "Stars (1-5)"), v("comment", "Their review")], { name: "Ayesha Khan", rating: 5, comment: "The app helped us find a donor in under an hour." }),
  T("reviewRejected", "Review not published", "Reviews & community", "Sent when a review is rejected.", [v("name", "Customer name"), v("reason", "Reason given by the moderator")], { name: "Ayesha Khan", reason: "Please remove personal phone numbers." }),
  T("reviewReply", "Reply to a review", "Reviews & community", "Sent when the team replies to a customer's review.", [v("name", "Customer name"), v("reply", "The team's reply"), v("comment", "Their review"), v("agent", "Who replied")], { name: "Ayesha Khan", reply: "Thank you so much — we're glad we could help!", comment: "The app helped us find a donor in under an hour.", agent: "Sara" }),
  T("adminAlert", "Staff alert", "Staff", "Sent to staff when something needs attention (see Notifications › Preferences).", [v("title", "Alert title"), v("message", "Details"), v("link", "Dashboard link")], { title: "3 organisations awaiting verification", message: "City Care Hospital and 2 others are waiting for review.", link: "https://admin.example.com/verification", severity: "warning", category: "verification", count: 3 }, "staff"),
  T("adminTest", "SMTP test email", "Staff", "The message sent by the “Send test email” button.", [v("admin", "Who ran the test")], { admin: "Admin" }, "staff"),
];

const byKey = Object.fromEntries(TEMPLATE_REGISTRY.map((t) => [t.key, t]));

module.exports = { TEMPLATE_REGISTRY, byKey };
