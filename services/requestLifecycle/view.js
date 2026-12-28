// What a participant sees of a card. The app renders exactly this:
// buttons come from `allowedActions` (D-22), the countdown from `deadline`, the chat
// line from `chatState`. A card never carries a phone number: the two sides use the
// in-app Chat and Calls (owner decision of 26 Dec 2026). The donor sees the seeker's
// full address only from Arrangement Confirmed (Q-DISC-2).
const sm = require("./stateMachine");
const { FINAL } = require("./statuses");
const { T } = require("./timers");
const { formatPktClock, pktDateKey } = require("../../utils/pkt");
const { haversineKm, validCoord } = require("../../utils/geo");
const { distanceBand } = require("../../utils/nearbyDonors");
const { DELETED_NAME } = require("../../utils/deletedAccount");

// Actions the API serves so far. Later Phase 1 steps add to this list; an action
// not on it is never offered, so the app never shows a button the server refuses.
const SERVED_ACTIONS = new Set([
  // Step 3
  "accept",
  "cant_help_now",
  "cancel_request",
  // Step 4
  "choose",
  "cancel_selection",
  "release",
  "no_longer_need",
  // Step 5
  "confirm_arrangement",
  "cancel_arrangement",
  "cant_proceed",
  "extend_start_time",
  "donation_started",
  "mark_complete",
  "remind_seeker",
  // Step 6: decision windows and Unlimited check-ins
  "extend_24h",
  "make_unlimited",
  "remove",
  "find_more_donors",
  "keep",
  "checkin_still_needed",
  "checkin_no_longer_needed",
  // Failure reports and Needs Attention statements (FD 12)
  "donation_didnt_happen",
  "i_have_donated",
]);

const COMPLETED = [FINAL.COMPLETED_SEEKER_CONFIRMED, FINAL.COMPLETED_ADMIN_VERIFIED];
/** The donor's public area, the one shown in donor search. */
const areaOf = (donor) => [donor.district, donor.province].filter(Boolean).join(", ");

/** The part of a location that is copied to the request and its cards. */
const placeOf = (l) => ({ province: l.province, city: l.city, addressLine: l.addressLine, ...(l.coords && l.coords.latitude != null ? { coords: { latitude: l.coords.latitude, longitude: l.coords.longitude } } : {}) });

/**
 * How far the donor is from the request's location, on both sides of a live card (UI/UX
 * G.5): km with one decimal, or a band when the donor hides the exact distance. Null when
 * either place is unknown. The coordinates themselves never leave the server.
 */
function distanceOf(loc, donor) {
  const a = loc.coords || {};
  const b = (donor && donor.location) || {};
  if (!validCoord(a.latitude, a.longitude) || !validCoord(b.latitude, b.longitude)) return null;
  const km = Math.round(haversineKm(a.latitude, a.longitude, b.latitude, b.longitude) * 10) / 10;
  return donor.showExactDistance === false ? { km: null, band: distanceBand(km) } : { km, band: null };
}

const iso = (d) => (d ? new Date(d).toISOString() : null);

function deadlineView(lc, now) {
  const d = lc.deadline || {};
  if (!d.at || d.pausedRemainingMs != null || sm.isHeld(lc) || sm.isFinal(lc)) return null;
  const at = new Date(d.at);
  return {
    kind: d.kind,
    at: iso(at),
    pktTime: formatPktClock(at),
    pktDate: pktDateKey(at),
    remainingMs: Math.max(0, at.getTime() - new Date(now).getTime()),
  };
}

/** The final status, who ended it, and the optional reason given with Can't Help Now (D-21 (4)). */
function finalView(lc) {
  const f = lc.final;
  if (!f || !f.status) return null;
  const declined = f.byKind === "donor" && [FINAL.REJECTED, FINAL.WITHDRAWN].includes(f.status);
  return { status: f.status, at: iso(f.at), by: f.byKind, reason: declined ? f.cause || null : null };
}

/** `seekerDeleted`: the seeker has no account any more, so nothing personal of theirs is shown. */
function cardView(card, role, now = new Date(), { donor = null, seekerDeleted = false, donorDeleted = !!card.donorAccountDeletedAt } = {}) {
  const lc = card.lc || {};
  const revealed = !!card.contactRevealedAt;
  const loc = card.seekerLocation || {};
  const seekerSees = role === "seeker";
  const final = (lc.final && lc.final.status) || null;
  return {
    id: String(card._id),
    engine: "v2",
    role,
    method: lc.method,
    requestId: String(lc.parentRequestId),
    unitId: String(lc.unitId),
    bloodGroup: card.requestedBloodType,
    stage: lc.stage || null,
    // The seeker of a card held as Donor Busy sees "Committed Elsewhere" (FD 5.2, K.2).
    label: lc.label || (role === "seeker" && (lc.holdReasons || []).includes("donor_busy") ? "committed_elsewhere" : null),
    holdReasons: lc.holdReasons || [],
    final: finalView(lc),
    deadline: deadlineView(lc, now),
    // While held the countdown is paused: "Paused · [time] kept" (UI/UX C).
    paused:
      sm.isHeld(lc) && !sm.isFinal(lc) && lc.deadline && lc.deadline.pausedRemainingMs != null
        ? { remainingMs: lc.deadline.pausedRemainingMs }
        : null,
    validity: lc.validity || null,
    // Appointment (I.1 to I.4): the fixed times on the card; they never pause
    appointment:
      lc.method === "appointment" && lc.appt
        ? {
            date: lc.appt.date,
            cutoff: iso(lc.appt.cutoff),
            chooseOpensAt: iso(lc.appt.chooseOpensAt),
            dateEnd: iso(lc.appt.dateEnd),
            multiUnit: !!lc.appt.multiUnit,
          }
        : null,
    allowedActions: sm.allowedActions(lc, role, now).filter((a) => SERVED_ACTIONS.has(a.action)),
    chatState: sm.chatState(lc),
    // Who an in-app call from this card rings; calls follow the chat rule (TB-2)
    callUserId: sm.chatState(lc) === "open" ? String((seekerSees ? donor && donor.userId : card.seekerId) || "") || null : null,
    version: lc.version || 0,
    t3ExtensionsLeft: Math.max(0, 2 - (lc.t3Extensions || 0)),
    needsAttentionAt: iso(lc.needsAttentionAt),
    // Donation Started · failure reported (G.6): who reported, and the reply window
    failure: lc.failure
      ? {
          reportedBy: lc.failure.reportedBy,
          reportedAt: iso(lc.failure.reportedAt),
          byMe: lc.failure.reportedBy === role,
          answeredAt: lc.failure.response ? iso(lc.failure.response.at) : null,
        }
      : null,
    // Unlimited check-in waiting for the seeker's answer (Q-SIM-7)
    checkIn: lc.checkIn && lc.checkIn.promptedAt ? { promptedAt: iso(lc.checkIn.promptedAt), prompts: lc.checkIn.prompts || 0 } : null,
    createdAt: iso(card.createdAt),
    acceptedAt: iso(lc.acceptedAt),
    // Footer: Help on every card; Report a Problem from Accepted onward (RL-95).
    canReportProblem: !!lc.acceptedAt,
    // K.3 final cards: until when this donor can't be asked again, and when a donor who
    // donated, or may have (Closed – Unverified), can receive requests again.
    requestAgainAt: seekerSees && final === FINAL.REJECTED && lc.final.at ? iso(new Date(new Date(lc.final.at).getTime() + T.REJECTION_BLOCK)) : null,
    availableAgainAt: !seekerSees && [...COMPLETED, FINAL.CLOSED_UNVERIFIED].includes(final) && donor ? iso(donor.nextAvailableDate) : null,
    // The seeker may rate the donor once, after a completed donation.
    rating: seekerSees && COMPLETED.includes(final) && (card.isRated || !donorDeleted) ? { stars: card.isRated ? card.rating : null } : null,
    seeker: {
      id: String(card.seekerId),
      name: seekerDeleted ? DELETED_NAME : card.seekerName || "",
      ...(seekerDeleted ? { deleted: true } : {}),
    },
    location: {
      province: loc.province || "",
      city: loc.city || "",
      addressLine: (seekerSees || revealed) && !seekerDeleted ? loc.addressLine || "" : "",
    },
    distance: final ? null : distanceOf(loc, donor),
    donor: donor
      ? {
          id: String(donor._id),
          name: donor.fullName || "",
          bloodType: donor.bloodType || "",
          area: areaOf(donor),
        }
      : { id: String(card.donorId), ...(donorDeleted ? { name: DELETED_NAME, deleted: true } : {}) },
  };
}

module.exports = { areaOf, distanceOf, placeOf, COMPLETED, cardView, finalView, deadlineView, SERVED_ACTIONS };
