// Notification matrix of the new Request Lifecycle as data (FD 14.3; Step 7).
//
// Policy (D-55, FD 14.1, 14.2):
//  - In-App is the durable record, written once per event and recipient
//    (eventKey). Lifecycle events go In-App to BOTH parties of the card, the person
//    who acted included (Q-NOT-1). Reminders and prompts go to the person they
//    address only.
//  - Push is best effort and goes to the recipients in this table. When a row has
//    no `push`, the recipients the state machine named for the event are used.
//  - Push and In-App open the live card; an ended card opens its history view,
//    which the app renders from the same card screen (Q-NOT-6, Q-NOT-7).
//  - Texts carry no names, phones or addresses (push payloads are identifiers only).
//  - Texts are written in the recipient's app language (Urdu in notificationsUr.js).
//    "[[ ... {by} ...]]" is the card's deadline in PKT; without a deadline it is left out.
const { pktParts, formatPktClock } = require("../../utils/pkt");
const UR = require("./notificationsUr");

const BOTH = ["seeker", "donor"];

// text: { seeker: [title, message], donor: [title, message] }
const EVENTS = {
  request_received: {
    push: ["donor"],
    category: "requests",
    text: { seeker: ["Request sent", "Your blood request was sent to the donor."], donor: ["New blood request", "A seeker needs blood. Open the request to respond.[[ Reply by {by}.]]"] },
  },
  accepted: { push: ["seeker"], text: { seeker: ["Request accepted", "The donor accepted your request. You can chat now."], donor: ["You accepted", "You accepted this request."] } },
  rejected: { push: ["seeker"], text: { seeker: ["Donor can't help now", "The donor can't help now. You can find another donor."], donor: ["Request declined", "You declined this request."] } },
  withdrawn: { push: ["seeker"], text: { seeker: ["Donor withdrew", "The donor can no longer help. You can find another donor."], donor: ["You withdrew", "You withdrew from this request."] } },
  cancelled_by_seeker: { push: ["donor"], text: { seeker: ["Request cancelled", "You cancelled this request."], donor: ["Request cancelled", "The seeker cancelled this request."] } },
  ended_by_seeker: { push: ["donor"], text: { seeker: ["Request ended", "You ended the request with this donor."], donor: ["Request ended", "The seeker no longer needs this donor."] } },
  released: { push: ["seeker"], text: { seeker: ["Donor released the request", "The donor released this request. You can find another donor."], donor: ["Request released", "You released this request."] } },
  pending_decision: {
    push: ["seeker"],
    text: { seeker: ["Response time ended", "The donor hasn't replied. Add 24 hours, make it Unlimited, find more donors or remove the request.[[ Decide by {by}.]]"], donor: ["Waiting for the seeker", "The response time ended. The seeker is deciding."] },
  },
  back_to_pending: { push: ["donor"], text: { seeker: ["Request open again", "Your request is open again."], donor: ["Request still open", "The seeker still needs blood. The request is open again.[[ Reply by {by}.]]"] } },
  a2_opened: { push: ["seeker"], text: { seeker: ["Keep this donor?", "The donor hasn't chosen you yet. Keep this donor or end the request with them.[[ Decide by {by}.]]"], donor: ["Waiting for the seeker", "The seeker is deciding whether to keep waiting."] } },
  kept: { push: ["donor"], text: { seeker: ["Donor kept", "You kept this donor."], donor: ["The seeker kept you", "The seeker still wants your help. Choose them when you are ready[[, by {by}]]."] } },
  expired: { push: ["seeker"], text: { seeker: ["Request expired", "This request expired. You can find another donor."], donor: ["Request expired", "This request expired."] } },
  seeker_selected: { push: ["seeker"], text: { seeker: ["The donor chose you", "The donor chose you. Please confirm the arrangement[[ by {by}]]."], donor: ["You chose the seeker", "Waiting for the seeker to confirm the arrangement."] } },
  // Cancel Selection: In-App only (Q-NOT-20)
  selection_cancelled: { push: [], text: { seeker: ["Selection cancelled", "The donor cancelled the selection. The request is back to Accepted."], donor: ["Selection cancelled", "You cancelled the selection."] } },
  arrangement_confirmed: { push: BOTH, text: { seeker: ["Arrangement confirmed", "The arrangement is confirmed. Use Chat or a call in the app to agree on the details."], donor: ["Arrangement confirmed", "The seeker confirmed. Use Chat or a call in the app to agree on the details.[[ Tap Donation Started by {by}.]]"] } },
  cancel_arrangement: { push: ["donor"], text: { seeker: ["Arrangement cancelled", "You cancelled the arrangement."], donor: ["Arrangement cancelled", "The seeker cancelled the arrangement."] } },
  cant_proceed: { push: ["seeker"], text: { seeker: ["Donor can't proceed", "The donor can't proceed. You can find another donor."], donor: ["Arrangement cancelled", "You told the seeker you can't proceed."] } },
  confirmation_time_ended: { push: BOTH, text: { seeker: ["Confirmation time ended", "The arrangement was not confirmed in time."], donor: ["Confirmation time ended", "The seeker did not confirm in time."] } },
  start_time_extended: { push: ["donor"], text: { seeker: ["Start time extended", "You gave the donor 24 more hours."], donor: ["Start time extended", "The seeker gave you 24 more hours to start the donation.[[ New deadline: {by}.]]"] } },
  donation_started: { push: BOTH, text: { seeker: ["Donation started", "The donor started the donation. Mark it complete when it is done."], donor: ["Donation started", "The seeker will mark the donation complete."] } },
  donation_not_started: { push: BOTH, text: { seeker: ["Donation not started", "The donation was not started in time."], donor: ["Donation not started", "The donation was not started in time."] } },
  completed: { push: BOTH, text: { seeker: ["Donation completed", "Thank you. The donation is complete."], donor: ["Donation completed", "Thank you for donating. Your 90-day rest starts now."] } },
  needs_attention: { push: BOTH, text: { seeker: ["Needs attention", "An Admin will review this donation."], donor: ["Needs attention", "An Admin will review this donation."] } },
  // Holds (D-55 E): Donor Busy pushes the held seeker (the donor who caused it gets
  // In-App), Unit Being Arranged the held donor (the seeker gets In-App) (Q-NOT-2, 3).
  on_hold_donor_busy: {
    push: ["seeker"],
    text: { seeker: ["Request on hold", "The donor is committed to another request. This one is on hold."], donor: ["Request on hold", "This request is on hold while you are committed elsewhere."] },
  },
  on_hold_unit: {
    push: ["donor"],
    text: { seeker: ["Request on hold", "This candidate is on hold while another donor is arranged."], donor: ["Request on hold", "This request is on hold while another donor is arranged for the unit."] },
  },
  active_again: { push: BOTH, text: { seeker: ["Request active again", "This request is active again."], donor: ["Request active again", "This request is active again."] } },
  unit_filled: { push: ["donor"], text: { seeker: ["Unit filled", "This unit was filled by another donor."], donor: ["Unit filled", "This unit was filled by another donor."] } },
  donor_donated_elsewhere: { push: ["seeker"], text: { seeker: ["Donor donated elsewhere", "The donor donated for another request. You can find another donor."], donor: ["Request closed", "Closed because you donated for another request."] } },
  // Streak (FD 14.3): the donor of a card renewed by an extension (Q-NOT-17) or
  // ended because the campaign ended (Q-NOT-19). The seeker keeps the In-App record.
  card_renewed: { push: ["donor"], text: { seeker: ["Campaign extended", "The donor's time on this unit was renewed."], donor: ["More time to choose", "The seeker extended the campaign. Your time on this request was renewed."] } },
  campaign_ended: { push: ["donor"], text: { seeker: ["Card ended", "This card ended because the campaign ended."], donor: ["Request ended", "The seeker's campaign ended, so this request closed."] } },
  // Appointment (FD 10, 14.3): the T4 decision has no Unlimited (Q-NOT-5); Window
  // Closed and Date Passed push both parties of each card (Q-NOT-13).
  appt_pending_decision: {
    push: ["seeker"],
    text: { seeker: ["Response time ended", "The donor hasn't replied. Add 24 hours, find more donors or remove the request.[[ Decide by {by}.]]"], donor: ["Waiting for the seeker", "The response time ended. The seeker is deciding."] },
  },
  appointment_window_closed: {
    push: BOTH,
    text: { seeker: ["Appointment window closed", "Choosing closed when the appointment date started. Create a new request if you still need blood."], donor: ["Appointment window closed", "Choosing closed when the appointment date started."] },
  },
  appointment_date_passed: {
    push: BOTH,
    text: { seeker: ["Appointment date passed", "The donor was still committed elsewhere when the date ended. Create a new request if you still need blood."], donor: ["Appointment date passed", "The appointment date ended while this request was on hold."] },
  },
  // Q-APT-8: sent once per actual change (the card's new version), with the new date
  appointment_date_changed: {
    push: ["donor"],
    text: { seeker: ["Appointment date changed", "You changed the appointment date to {date}."], donor: ["Appointment date changed", "The seeker changed the appointment date to {date}."] },
  },
  // The other party only (Q-LOCK-6)
  account_closed: { addressed: true, text: { seeker: ["Request closed", "This request closed because the donor's account was closed. You can find another donor."], donor: ["Request closed", "This request closed because the seeker's account was closed."] } },
  // Prompts and reminders: only the person addressed, In-App and Push.
  checkin: { inApp: ["seeker"], push: ["seeker"], text: { seeker: ["Do you still need blood?", "Your Unlimited request is open. Do you still need blood?"] } },
  checkin_second: { inApp: ["seeker"], push: ["seeker"], text: { seeker: ["Do you still need blood?", "Please answer, or the request ends in 24 hours."] } },
  remind_seeker: { inApp: ["seeker"], push: ["seeker"], text: { seeker: ["Please confirm the donation", "The donor asks you to mark the donation as complete if it is done."] } },
  release_prompt: { inApp: ["donor"], push: ["donor"], text: { donor: ["Release your held requests", "Release requests that are on hold for you, so those seekers can find another donor."] } },
  rem_a1: { inApp: ["donor"], push: ["donor"], text: { donor: ["Choose the seeker or let them know", "Half of your time to choose this seeker has passed.[[ Choose by {by}.]]"] } },
  rem_a2: { inApp: ["seeker"], push: ["seeker"], text: { seeker: ["Decide about this donor", "Keep this donor or end the request with them[[ by {by}]]."] } },
  rem_t2: { inApp: ["seeker"], push: ["seeker"], text: { seeker: ["Confirm the arrangement", "Please confirm the arrangement[[ by {by}]]."] } },
  rem_t3: {
    inApp: BOTH,
    push: BOTH,
    text: { seeker: ["Donor's start deadline is near", "The donor's start deadline is near[[: {by}]]. Extend it if needed."], donor: ["Tap Donation Started soon", "Tap Donation Started before your deadline[[: {by}]]."] },
  },
  rem_d9: { inApp: ["seeker"], push: ["seeker"], text: { seeker: ["Is the donation done?", "Mark the donation as complete when it is done."] } },
  // Failure reports, Needs Attention and the Admin outcome (FD 12, 13; G.7, G.8)
  failure_reported: {
    push: null, // the other party, named by the state machine
    text: {
      seeker: ["Donation reported as not happened", "Please reply[[ by {by}]]: agree, or mark the donation as complete."],
      donor: ["Donation reported as not happened", "Please reply[[ by {by}]]: agree with Can't Proceed, or tap I Have Donated Blood."],
    },
  },
  donation_not_completed: { push: BOTH, text: { seeker: ["Donation not completed", "Both of you said the donation didn't happen. You can find another donor."], donor: ["Donation not completed", "Both of you said the donation didn't happen. You stay eligible."] } },
  admin_outcome_completed: {
    push: BOTH,
    text: { seeker: ["Admin outcome: Completed", "An Admin verified the donation. You can appeal within 7 days."], donor: ["Admin outcome: Completed", "An Admin verified your donation. Your 90-day rest counts from the donation date."] },
  },
  admin_outcome_not_completed: {
    push: BOTH,
    text: { seeker: ["Admin outcome: Not completed", "An Admin recorded that the donation didn't happen. You can find another donor."], donor: ["Admin outcome: Not completed", "An Admin recorded that the donation didn't happen. You can appeal within 7 days."] },
  },
  admin_outcome_unverified: {
    push: BOTH,
    text: { seeker: ["Admin outcome: Closed – Unverified", "An Admin could not verify the donation. You can find another donor or appeal within 7 days."], donor: ["Admin outcome: Closed – Unverified", "An Admin could not verify the donation. You can appeal within 7 days."] },
  },
  appeal_changed: { push: BOTH, text: { seeker: ["Appeal decided", "A different Admin reviewed the appeal and changed the outcome."], donor: ["Appeal decided", "A different Admin reviewed the appeal and changed the outcome."] } },
  // Addressed to one party (the recipient comes with the event)
  appeal_upheld: { addressed: true, text: { seeker: ["Appeal decided", "A different Admin reviewed your appeal. The outcome stays the same."], donor: ["Appeal decided", "A different Admin reviewed your appeal. The outcome stays the same."] } },
  restriction_applied: {
    addressed: true,
    text: { seeker: ["Account restricted for 7 days", "You did not respond to Admin contact. You can hold one active request until it ends. You can appeal."], donor: ["Account restricted for 7 days", "You did not respond to Admin contact. You won't get new requests until it ends. You can appeal."] },
  },
  restriction_lifted: { addressed: true, text: { seeker: ["Restriction lifted", "An Admin lifted the restriction on your account."], donor: ["Restriction lifted", "An Admin lifted the restriction. You can receive requests again."] } },
  presumed_rest_lifted: { addressed: true, text: { donor: ["You can receive requests again", "An Admin ended your 90-day rest early. You can receive requests again."] } },
  rem_fail: {
    addressed: true,
    text: { seeker: ["Please reply about the donation", "12 hours left to reply to the report that the donation didn't happen.[[ Reply by {by}.]]"], donor: ["Please reply about the donation", "12 hours left to reply to the report that the donation didn't happen.[[ Reply by {by}.]]"] },
  },
  // Eligible again after 90 days: donor, In-App only (Q-NOT-21)
  eligible_again: { inApp: ["donor"], push: [], category: "eligibility", text: { donor: ["You can receive requests again", "Your 90-day rest has ended. You can receive blood requests again."] } },
};

// Campaign-level events (FD 11, 14.3): to the seeker only, opening the campaign.
const CAMPAIGN_EVENTS = {
  campaign_decision: { push: true, text: ["Campaign deadline reached", "Decide[[ by {by}]]: extend, make it Unlimited, adjust units or end the campaign."] },
  campaign_checkin: { push: true, text: ["Do you still need blood?", "Your Unlimited campaign is open. Do you still need blood?"] },
  campaign_checkin_second: { push: true, text: ["Do you still need blood?", "Please answer, or the campaign ends in 24 hours."] },
  // In-App only: the ending of the donor's card already sent the seeker its Push (D-55 C)
  unit_reopened: { push: false, text: ["A unit needs a donor", "A unit of your campaign is open again. Suggested donors are ready for 12 hours."] },
  campaign_fulfilled: { push: true, text: ["Campaign fulfilled", "Every unit of your campaign is complete. Thank you."] },
  campaign_partially_fulfilled: { push: true, text: ["Campaign ended", "Your campaign ended partially fulfilled."] },
  campaign_not_fulfilled: { push: true, text: ["Campaign ended", "Your campaign ended without a completed unit."] },
};

// The donor contact limit (sendLimit.js): sent once to a user who was refused, when
// they can send again.
const LIMIT_TEXT = ["You can contact donors again", "Your hourly limit has room again. You can send more blood requests now."];

const MONTHS = {
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  ur: ["جنوری", "فروری", "مارچ", "اپریل", "مئی", "جون", "جولائی", "اگست", "ستمبر", "اکتوبر", "نومبر", "دسمبر"],
};
const two = (n) => String(n).padStart(2, "0");

/** "26 Dec, 2:47 PM PKT"; the end of a day reads "26 Dec, 24:00 PKT", as in the app. */
function deadlineText(at, lang = "en") {
  const p = pktParts(at);
  const dayEnd = p.hour === 0 && p.minute === 0;
  const d = dayEnd ? pktParts(new Date(new Date(at).getTime() - 1)) : p;
  const day = `${d.day} ${MONTHS[lang][d.month - 1]}`;
  if (lang === "ur") return `${day}، ${dayEnd ? "24:00" : `${two(p.hour)}:${two(p.minute)}`}`;
  return `${day}, ${dayEnd ? "24:00" : formatPktClock(new Date(at))} PKT`;
}

const DAYS = {
  en: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  ur: ["اتوار", "پیر", "منگل", "بدھ", "جمعرات", "جمعہ", "ہفتہ"],
};
/** "2026-12-26" as "Sat 26 Dec 2026". */
const dateText = (key, lang = "en") => `${DAYS[lang][new Date(`${key}T00:00:00Z`).getUTCDay()]} ${Number(key.slice(8, 10))} ${MONTHS[lang][Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;

/** Fills a text. A part in [[ ]] is kept only when the event has a deadline. */
function fill(text, { by = null, date = null } = {}, lang = "en") {
  return text
    .replace(/\[\[(.*?)\]\]/g, by ? "$1" : "")
    .split("{by}")
    .join(by ? deadlineText(by, lang) : "")
    .split("{date}")
    .join(date ? dateText(date, lang) : "");
}

// ------------------------------------------------------------------ in the open app
// How the open app shows an event (sent live with the In-App record, never stored):
//   high    a banner that stays longer: the user must act or a deadline runs, or a
//           commitment started or ended
//   normal  a short banner: the other party did something worth knowing
//   quiet   no banner: only the inbox and the lists change
// Nobody gets a banner for what they just did themselves, although In-App goes to both.
const HIGH = new Set([
  "request_received", "accepted", "pending_decision", "appt_pending_decision", "a2_opened", "seeker_selected", "arrangement_confirmed",
  "cancel_arrangement", "cant_proceed", "confirmation_time_ended", "donation_started", "donation_not_started", "completed",
  "needs_attention", "failure_reported", "rem_t2", "rem_t3", "rem_a2", "rem_fail", "checkin_second", "remind_seeker", "release_prompt",
  "restriction_applied", "campaign_decision", "campaign_checkin_second",
]);
// Pushed to both parties, but one of them did it
const DONE_BY = { arrangement_confirmed: "seeker", donation_started: "donor", completed: "seeker" };

/** "high" | "normal" | "quiet" for one recipient. `pushed`: the matrix sends them a Push. */
function priorityOf(event, role, pushed) {
  if (!pushed || DONE_BY[event] === role) return "quiet";
  return HIGH.has(event) ? "high" : "normal";
}

const langOf = (lang) => (lang === "ur" ? "ur" : "en");
/** [title, message] of a card event for one role, in the recipient's language. */
function cardText(event, role, vars, lang) {
  const l = langOf(lang);
  return ((l === "ur" && UR[event] && UR[event][role]) || EVENTS[event].text[role]).map((x) => fill(x, vars, l));
}
/** [title, message] of a campaign event. */
function campaignText(event, vars, lang) {
  const l = langOf(lang);
  return ((l === "ur" && UR[event] && UR[event].seeker) || CAMPAIGN_EVENTS[event].text).map((x) => fill(x, vars, l));
}

const limitText = (lang) => (langOf(lang) === "ur" ? UR.send_limit_open.seeker : LIMIT_TEXT);

const expand = (to) => (to === "both" ? BOTH : to ? [to] : []);

/**
 * Who gets what for one event. `effectTo` is the recipient the state machine named
 * ("seeker" | "donor" | "both"); `inAppOnly` drops Push.
 * Returns { inApp: [role], push: [role], category } or null; cardText writes the texts.
 */
function plan(event, { effectTo = null, inAppOnly = false } = {}) {
  const spec = EVENTS[event];
  if (!spec) return null;
  // An addressed event goes, In-App and Push, only to the party named with it.
  const inAppRoles = spec.addressed ? expand(effectTo) : spec.inApp || BOTH;
  const pushRoles = inAppOnly ? [] : spec.addressed || spec.push == null ? expand(effectTo) : spec.push;
  return {
    inApp: inAppRoles.filter((r) => spec.text[r]),
    push: pushRoles.filter((r) => inAppRoles.includes(r)),
    category: spec.category || "status",
  };
}

module.exports = { EVENTS, CAMPAIGN_EVENTS, plan, priorityOf, cardText, campaignText, limitText, deadlineText };
