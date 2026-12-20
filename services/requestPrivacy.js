// What a DONOR may see about the SEEKER of a blood request.
//
// Rule (Request Lifecycle FD §15, Q-DISC-2; owner instruction of 20 Dec 2026):
// the seeker's phone number and full address are shared with the donor only from
// Arrangement Confirmed, never before. Until then the donor sees the seeker's name,
// city and province, the blood group and the request itself.
//
// "Arrangement Confirmed" is a stage of the redesigned lifecycle. That engine stamps
// `contactRevealedAt` on the request when the seeker confirms the arrangement. No
// status of the current (legacy) engine is treated as Arrangement Confirmed, so for
// every legacy request the contact details stay withheld (no mapping by similar
// status names, owner decision D-2).
//
// Every endpoint, socket event or e-mail that shows a request to its donor must pass
// it through `donorViewOfRequest` / `seekerCardForDonor`.
//
// The rule is symmetric (owner decision of 20 Dec 2026, Phase 0 review): the
// DONOR's phone number is also hidden from the seeker until Arrangement Confirmed.
// Every seeker-facing donor card or request goes through `donorPhoneForSeeker` /
// `seekerViewOfRequest`. Chat and in-app calls do not use phone numbers and keep
// working at every stage they are allowed today.

const canDonorSeeSeekerContact = (request) => {
  if (!request) return false;
  const at = request.contactRevealedAt;
  if (!at) return false;
  const t = new Date(at).getTime();
  return Number.isFinite(t);
};

const str = (v) => (v == null ? "" : String(v));

/**
 * The `seekerId` object the donor's app renders ({ _id, fullName, phone, email,
 * profilePicture, location, city, province, addressLine }), with the contact fields
 * empty unless the arrangement is confirmed. `contactShared` tells the app why.
 */
const seekerCardForDonor = (request, seekerUser = {}) => {
  const r = request || {};
  const loc = r.seekerLocation || {};
  const reveal = canDonorSeeSeekerContact(r);
  const user = seekerUser || {};
  const city = str(loc.city);
  const province = str(loc.province);
  return {
    _id: user._id || r.seekerId || null,
    fullName: str(r.seekerName) || "Blood Seeker",
    profilePicture: str(user.profilePicture),
    city,
    province,
    phone: reveal ? str(r.seekerPhone) : "",
    email: reveal ? str(user.email) : "",
    addressLine: reveal ? str(loc.addressLine) : "",
    location: reveal
      ? [loc.addressLine, loc.city, loc.province].filter(Boolean).join(", ")
      : [city, province].filter(Boolean).join(", "),
    contactShared: reveal,
  };
};

/**
 * A plain request object as the donor may receive it: the raw seeker contact
 * fields are removed (or kept only once revealed) and `seekerId` is replaced by
 * `seekerCardForDonor`. Accepts a Mongoose document or a plain object.
 */
const donorViewOfRequest = (request, seekerUser) => {
  const obj = request && typeof request.toObject === "function" ? request.toObject() : { ...(request || {}) };
  const reveal = canDonorSeeSeekerContact(obj);
  const populatedSeeker =
    obj.seekerId && typeof obj.seekerId === "object" && !(obj.seekerId instanceof Date) && obj.seekerId._id
      ? obj.seekerId
      : null;
  const card = seekerCardForDonor(
    { ...obj, seekerId: populatedSeeker ? populatedSeeker._id : obj.seekerId },
    seekerUser || populatedSeeker || {},
  );
  const loc = obj.seekerLocation || {};
  const out = { ...obj, seekerId: card };
  if (reveal) return out;
  out.seekerPhone = "";
  out.seekerLocation = { province: str(loc.province), city: str(loc.city), addressLine: "" };
  return out;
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

/**
 * A request as its SEEKER may receive it: a populated `donorId` loses its
 * `mobileNumber` until the arrangement is confirmed. Accepts a document or a
 * plain object; never mutates the input.
 */
const seekerViewOfRequest = (request) => {
  const obj = request && typeof request.toObject === "function" ? request.toObject() : { ...(request || {}) };
  const reveal = canSeekerSeeDonorContact(obj);
  const d = obj.donorId;
  if (d && typeof d === "object" && !(d instanceof Date) && d._id) {
    const donor = { ...d, mobileNumber: reveal ? d.mobileNumber || null : null };
    obj.donorId = donor;
  }
  obj.contactShared = reveal;
  return obj;
};

module.exports = {
  canDonorSeeSeekerContact,
  canSeekerSeeDonorContact,
  isContactRevealed,
  seekerCardForDonor,
  donorViewOfRequest,
  donorPhoneForSeeker,
  seekerViewOfRequest,
};
