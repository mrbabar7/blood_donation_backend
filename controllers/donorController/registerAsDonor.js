const { Donor } = require("../../models/formModel");
const User = require("../../models/userMode");
const UserRestriction = require("../../models/userRestrictionModel");
const { checkPlace } = require("../../services/places");
const { localize } = require("../../utils/localizedMessages");
const { sendToUser } = require("../../email-sender/mailer");
const { readPrefs } = require("../../utils/notificationPrefs");
const { createNotification } = require("../notificationController");

/**
 * A rest period or an Admin restriction that was running when the person deleted an
 * earlier donor profile still applies to the new one (D-24, FD 13).
 */
async function continueLimits(userId, donor) {
  const now = new Date();
  const [user, restriction] = await Promise.all([
    User.findById(userId).select("donorRest").lean(),
    UserRestriction.findOne({ userId, role: "donor", liftedAt: null, until: { $gt: now } }).lean(),
  ]);
  const set = {};
  const rest = user && user.donorRest;
  if (rest && rest.until && new Date(rest.until) > now) {
    Object.assign(set, { isAvailable: false, nextAvailableDate: rest.until, lastDonationDate: rest.lastDonationDate, availabilityReconciled: false });
  }
  if (restriction) set.requestRestrictedUntil = restriction.until;
  if (!Object.keys(set).length) return;
  await Donor.updateOne({ _id: donor._id }, { $set: set });
  // A lift by an Admin must reach the new profile
  if (restriction) await UserRestriction.updateOne({ _id: restriction._id }, { $set: { donorId: donor._id } });
  Object.assign(donor, set);
}

exports.registerAsDonor = async (req, res) => {
  try {
    const userIdFromToken = req.user.id || req.user._id;
    const existingDonor = await Donor.findOne({ userId: userIdFromToken });

    if (existingDonor) {
      return res
        .status(400)
        .json({ success: false, message: localize(req, "alreadyRegisteredDonor") });
    }

    const { donorCode, cardIssuedAt, cardVerifiedAt, nextAvailableDate, ...body } = req.body;
    if (body.province && body.district) {
      const place = await checkPlace(body.province, body.district);
      if (!place.ok) return res.status(400).json({ success: false, field: place.field, message: localize(req, `${place.field}NotListed`) });
      Object.assign(body, { province: place.province, district: place.city });
    }
    // The main push switch moves with the person: off before registering stays off
    const account = await User.findById(userIdFromToken).select("notificationPrefs").lean();
    const newDonor = new Donor({ pushNotificationsEnabled: readPrefs(account).pushEnabled, ...body, userId: userIdFromToken });
    await newDonor.save();
    await continueLimits(userIdFromToken, newDonor);

    sendToUser(
      userIdFromToken,
      "donorRegistered",
      { bloodType: newDonor.bloodType, city: newDonor.district },
      { req },
    );
    createNotification({
      userId: userIdFromToken,
      title: "You're now a donor",
      message: "Your donor profile is live. People who urgently need blood can now find and contact you. Thank you for helping save lives!",
      link: "/(tabs)/home",
      emailCopy: false,
    });

    res
      .status(201)
      .json({
        success: true,
        message: localize(req, "donorProfileCreated"),
        donor: newDonor,
      });
  } catch (error) {
    console.error("Register Donor Error:", error);
    res
      .status(500)
      .json({
        success: false,
        message: localize(req, "errorRegisteringDonor"),
        error: error.message,
      });
  }
};
