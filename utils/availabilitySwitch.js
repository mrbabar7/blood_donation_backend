// The donor's own Availability switch (new Request Lifecycle, blocker TB-4).
// Donor.isAvailable mixes the donor's choice with the post-donation rest window.
// `availabilitySwitch` is written only when a donor uses the switch; until then the
// choice is derived here, so no donor document has to be migrated:
//   - a donor inside a rest window is presumed to have the switch ON (the rest
//     window, not the donor, turned isAvailable off);
//   - otherwise the switch equals isAvailable.
const isResting = (donor, now = new Date()) =>
  !!(donor && donor.nextAvailableDate && new Date(donor.nextAvailableDate).getTime() > now.getTime());

function availabilitySwitchOf(donor, now = new Date()) {
  if (!donor) return false;
  if (typeof donor.availabilitySwitch === "boolean") return donor.availabilitySwitch;
  if (isResting(donor, now)) return true;
  return donor.isAvailable !== false;
}

module.exports = { availabilitySwitchOf, isResting };
