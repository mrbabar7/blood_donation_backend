// Seekability (D-23, D-25; approved 21 Dec 2026): how free a donor is to take a new
// request, shown as a percentage on discovery and suggestions.
//
//   Seekability = 100% - 10 points per open request, never below 10%
//
// Open requests are the donor's Pending and Accepted cards from every seeker, On Hold
// ones included (a held card counts in its stage), Streak cards one per Unit card,
// and legacy requests still Pending, Accepted or On Hold. Final cards never count.
// It is hidden (null), not 0%, when the donor can't take a request at all: committed
// (the Commitment Lock of either engine), resting, restricted, or Availability off.
// Seekability never overrides the Lock or Eligibility; it only orders and informs.
const { availabilitySwitchOf, isResting } = require("../../utils/availabilitySwitch");

const STEP = 10;
const FLOOR = 10;
const LEGACY_OPEN = Object.freeze(["pending", "accepted", "on_hold"]);

const future = (d, now) => !!d && new Date(d).getTime() > new Date(now).getTime();

/** Why the percentage is hidden for this donor, or null when it is shown. */
function hiddenReason(donor, now = new Date()) {
  if (!donor) return "not_found";
  if (donor.commitmentCardId || donor.activeDonationRequestId) return "committed";
  if (isResting(donor, new Date(now))) return "resting";
  if (future(donor.acceptBlockedUntil, now) || future(donor.requestRestrictedUntil, now)) return "restricted";
  if (!availabilitySwitchOf(donor, new Date(now))) return "unavailable";
  return null;
}

/** The percentage for `open` open requests (0..). */
const percent = (open) => Math.max(FLOOR, 100 - STEP * Math.max(0, Number(open) || 0));

/** Seekability of a donor: { open, percent } or { open, percent: null } when hidden. */
function seekabilityOf(donor, open, now = new Date()) {
  const hidden = hiddenReason(donor, now);
  return { open, percent: hidden ? null : percent(open), hidden };
}

module.exports = { STEP, FLOOR, LEGACY_OPEN, hiddenReason, percent, seekabilityOf };
