// What a DONOR may see about the SEEKER of a blood request.
//
// Rule (Request Lifecycle FD §15, Q-DISC-2; owner instruction of 20 Dec 2026):
// the seeker's phone number and full address are shared with the donor only from
// Arrangement Confirmed, never before. Until then the donor sees the seeker's name,
// city and province, the blood group and the request itself.
//
// "Arrangement Confirmed" is a stage of the redesigned lifecycle. That engine stamps
// `contactRevealedAt` on the request when the seeker confirms the arrangement. Requests
// made before the Request Lifecycle never had it, so their contact details stay
// withheld (owner decision D-2).
//
// Requests reach the app only as cards (services/requestLifecycle/view.js), which
// follow the same `contactRevealedAt` rule.
//
// The rule is symmetric (owner decision of 20 Dec 2026, Phase 0 review): the
// DONOR's phone number is also hidden from the seeker until Arrangement Confirmed.
// Every seeker-facing donor profile goes through `donorPhoneForSeeker`. Chat and in-app calls do not use phone numbers and keep
// working at every stage they are allowed today.

const canDonorSeeSeekerContact = (request) => {
  if (!request) return false;
  const at = request.contactRevealedAt;
  if (!at) return false;
  const t = new Date(at).getTime();
  return Number.isFinite(t);
};

// Same rule in the other direction: has the arrangement been confirmed?
const isContactRevealed = canDonorSeeSeekerContact;
const canSeekerSeeDonorContact = canDonorSeeSeekerContact;

/**
 * The donor's phone number as a seeker may receive it on a donor card: only when
 * this seeker's request with the donor records `contactRevealedAt`, else null.
 */
const donorPhoneForSeeker = (request, donor) => {
  if (!canSeekerSeeDonorContact(request) || !donor) return null;
  return donor.mobileNumber || null;
};

module.exports = { canDonorSeeSeekerContact, canSeekerSeeDonorContact, isContactRevealed, donorPhoneForSeeker };
