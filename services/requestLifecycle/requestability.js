// Can this seeker send a new request to this donor now? One rule for sending,
// discovery and the availability alert (blocker TB-3, RL-10, RL-50, RL-83).
//
// The rule looks at BOTH engines: the legacy one-active-donation mutex
// (Donor.activeDonationRequestId) and the new Commitment Lock (Donor.commitmentCardId),
// and open requests of either engine between the same seeker and donor (D-3).
//
// `evaluate` is pure: it takes the facts and the time and returns the first reason a
// request is refused, or { ok: true }. `loadFacts` gathers the facts through the
// repository (services/requestLifecycle/repo.js).
const { availabilitySwitchOf, isResting } = require("../../utils/availabilitySwitch");
const { T } = require("./timers");

// Checked in this order; the first that applies is returned.
const REASONS = Object.freeze({
  DONOR_NOT_FOUND: 404,
  SELF_REQUEST: 400,
  BLOCKED: 403,
  DONOR_SUSPENDED: 403,
  SEEKER_BLOCKED: 403,
  DONOR_COMMITTED: 409,
  DONOR_UNAVAILABLE: 409,
  DONOR_RESTING: 409,
  DONOR_RESTRICTED: 409,
  ALREADY_REQUESTED: 409,
  REJECTION_BLOCK: 409,
});

const refuse = (code, extra = {}) => ({ ok: false, status: REASONS[code], code, ...extra });
const future = (d, now) => !!d && new Date(d).getTime() > new Date(now).getTime();

/**
 * facts: {
 *   donor,                  // Donor document (lean) or null
 *   seekerUserId,
 *   blocked,                // a user block in either direction
 *   seekerCompletionBlock,  // legacy: unconfirmed finished donation (existing rule)
 *   openLegacyRequest,      // legacy request between the pair in an open status
 *   openV2Card,             // new-engine card between the pair that is not final
 *   lastRejectionAt,        // newest "Rejected" final of the pair (new engine)
 * }
 */
function evaluate(facts, now = new Date()) {
  const { donor } = facts;
  if (!donor) return refuse("DONOR_NOT_FOUND");
  if (String(donor.userId) === String(facts.seekerUserId)) return refuse("SELF_REQUEST");
  if (facts.blocked) return refuse("BLOCKED");
  if (donor.isSuspended) return refuse("DONOR_SUSPENDED");
  if (facts.seekerCompletionBlock) return refuse("SEEKER_BLOCKED");
  // Commitment Lock of either engine (D-22, TB-3)
  if (donor.commitmentCardId || donor.activeDonationRequestId) return refuse("DONOR_COMMITTED");
  // Not Eligible (90 days, D-24) is the rest window; it shows "Available again on"
  if (isResting(donor, new Date(now))) return refuse("DONOR_RESTING", { until: new Date(donor.nextAvailableDate) });
  if (!availabilitySwitchOf(donor, new Date(now))) return refuse("DONOR_UNAVAILABLE");
  if (future(donor.acceptBlockedUntil, now)) return refuse("DONOR_RESTRICTED", { until: new Date(donor.acceptBlockedUntil) });
  // Non-cooperation restriction (FD 13): no new requests while it lasts
  if (future(donor.requestRestrictedUntil, now)) return refuse("DONOR_RESTRICTED", { until: new Date(donor.requestRestrictedUntil) });
  // The same donor is never in two active requests from the same seeker (D-3)
  if (facts.openLegacyRequest || facts.openV2Card) return refuse("ALREADY_REQUESTED");
  // 24h block after the donor rejected this seeker (D-21)
  if (facts.lastRejectionAt) {
    const until = new Date(new Date(facts.lastRejectionAt).getTime() + T.REJECTION_BLOCK);
    if (future(until, now)) return refuse("REJECTION_BLOCK", { until });
  }
  return { ok: true };
}

/** Gathers the facts for `evaluate` through the repository. */
async function loadFacts(repo, { seekerUserId, donorId, now = new Date() }) {
  const donor = await repo.getDonor(donorId);
  if (!donor) return { donor: null, seekerUserId };
  const [blocked, seekerCompletionBlock, openLegacyRequest, openV2Card, lastRejectionAt] = await Promise.all([
    repo.isBlockedBetween(seekerUserId, donor.userId),
    repo.seekerCompletionBlock(seekerUserId, now),
    repo.findOpenLegacyRequest(seekerUserId, donor._id),
    repo.findOpenV2Card(seekerUserId, donor._id),
    repo.lastRejectionAt(seekerUserId, donor._id, new Date(new Date(now).getTime() - T.REJECTION_BLOCK)),
  ]);
  return { donor, seekerUserId, blocked, seekerCompletionBlock, openLegacyRequest, openV2Card, lastRejectionAt };
}

async function check(repo, { seekerUserId, donorId, now = new Date() }) {
  return evaluate(await loadFacts(repo, { seekerUserId, donorId, now }), now);
}

module.exports = { evaluate, loadFacts, check, REASONS };
