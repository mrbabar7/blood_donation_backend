const { Donor } = require("../../models/formModel");
const { recheckDonorAlerts } = require("../../services/availabilityAlerts");
const { checkPlace } = require("../../services/places");
const { localize } = require("../../utils/localizedMessages");
const { validatePhone } = require("../../utils/phone");

const BLOOD_GROUPS = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"];

/** The first of these answers that is changed to something not allowed; one saved earlier may stay as it is. */
function wrongAnswer(donor, sent) {
  const changed = (k) => sent[k] !== undefined && sent[k] !== donor[k];
  if (changed("fullName") && !(typeof sent.fullName === "string" && sent.fullName.trim())) return { field: "fullName", text: "fullNameNeeded" };
  if (changed("mobileNumber") && validatePhone(sent.mobileNumber).error) return { field: "mobileNumber", text: "phoneNotValid" };
  if (changed("bloodType") && !BLOOD_GROUPS.includes(sent.bloodType)) return { field: "bloodType", text: "bloodGroupNotListed" };
  return null;
}

exports.updateDonorProfile = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const donor = await Donor.findOne({ userId });

    if (!donor) {
      return res
        .status(404)
        .json({ success: false, message: localize(req, "donorProfileNotFound") });
    }

    const updatedData = req.body;
    const wrong = wrongAnswer(donor, updatedData);
    if (wrong) return res.status(400).json({ success: false, field: wrong.field, message: localize(req, wrong.text) });
    const today = new Date();
    const nextAvailable = donor.nextAvailableDate
      ? new Date(donor.nextAvailableDate)
      : null;

    // Prevent bypassing 90-day recovery lock
    if (nextAvailable && nextAvailable > today) {
      if (
        updatedData.isAvailable === true ||
        updatedData.isAvailable === "true"
      ) {
        return res.status(403).json({
          success: false,
          message: localize(req, "availabilityLocked90Days"),
        });
      }
    }

    // Availability switch (Q-DISC-5, RL-52, RL-78): cannot be turned off while the
    // donor is under the Commitment Lock of the new Request Lifecycle. The donor's
    // own choice is also kept in availabilitySwitch (TB-4), apart from resting.
    const switchValue =
      updatedData.isAvailable === true || updatedData.isAvailable === "true"
        ? true
        : updatedData.isAvailable === false || updatedData.isAvailable === "false"
          ? false
          : null;
    if (switchValue === false && donor.commitmentCardId) {
      return res.status(409).json({
        success: false,
        code: "SWITCH_LOCKED_COMMITTED",
        message: localize(req, "availabilityLockedCommitted"),
      });
    }
    delete updatedData.availabilitySwitch;
    if (switchValue !== null) donor.availabilitySwitch = switchValue;

    // A city of its own province; one saved before the list changed may stay as it is
    const province = updatedData.province ?? donor.province;
    const district = updatedData.district ?? donor.district;
    if (province !== donor.province || district !== donor.district) {
      const place = await checkPlace(province, district);
      if (!place.ok) return res.status(400).json({ success: false, field: place.field, message: localize(req, `${place.field}NotListed`) });
      Object.assign(updatedData, { province: place.province, district: place.city });
      // The position belongs to the place before, unless a new one is sent
      if (updatedData.location === undefined) updatedData.location = { latitude: null, longitude: null };
    }

    Object.keys(updatedData).forEach((key) => {
      if (!["nextAvailableDate", "userId", "donorCode", "cardIssuedAt", "cardVerifiedAt"].includes(key)) {
        donor[key] = updatedData[key];
      }
    });

    await donor.save();
    // Switched on: seekers waiting on this donor are told, if they can request now (D-61)
    if (switchValue === true) recheckDonorAlerts(donor._id);

    // Switched off with cards still open: they continue, and the app reminds the
    // donor about them (RL-78). Counts cards only.
    let openCards;
    if (switchValue === false) {
      const { DonationRequest } = require("../../models/formModel");
      openCards = await DonationRequest.countDocuments({ engine: "v2", donorId: donor._id, "lc.final.status": null });
    }

    res.status(200).json({
      success: true,
      message: localize(req, "profileUpdatedSuccess"),
      donor,
      ...(openCards !== undefined ? { openCards } : {}),
    });
  } catch (error) {
    console.error("Update Error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
};
