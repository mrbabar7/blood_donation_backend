const { Donor } = require("../../models/formModel");
const { shapeNearbyDonor } = require("../../utils/nearbyDonors");

exports.showLandingPageDonors = async (req, res) => {
  try {
    const currentUserId = req.user ? req.user.id || req.user._id : null;
    const { bloodType, district, province } = req.query;

    const today = new Date();

    let query = {
      $or: [{ nextAvailableDate: { $gt: today } }, { isAvailable: true }],
      isSuspended: { $ne: true },
      appearsInPublicSearch: { $ne: false },
      // A donor under the Commitment Lock is hidden from discovery (D-29, RL-50).
      commitmentCardId: null,
      // A donor under a non-cooperation restriction is hidden too (FD 13, Q-ADM-4).
      requestRestrictedUntil: { $not: { $gt: new Date() } },
      // A donor who turned the Availability switch off is never listed (FD 15).
      availabilitySwitch: { $ne: false },
    };

    if (currentUserId) {
      query.userId = { $ne: currentUserId };
    }
    if (bloodType) {
      query.bloodType = bloodType;
    }
    if (province) {
      query.province = province;
    }
    if (district) {
      query.district = { $regex: `^${district.trim()}$`, $options: "i" };
    }

    // Safety cap: this used to return EVERY matching donor, which is fine for
    // a few hundred but turns into a huge, slow response (and memory spike)
    // once the donor base grows. Adjustable via HERO_SEARCH_MAX.
    const HERO_MAX = Number(process.env.HERO_SEARCH_MAX) || 1000;
    const donors = await Donor.find(query).limit(HERO_MAX).lean();

    // This list is open to people who aren't signed in: only what a donor card shows, never the
    // donor's position, age, phone number or account flags.
    const donorsWithStatus = donors.map((donor) => ({
      ...shapeNearbyDonor(donor, { now: today, distanceKmValue: null }),
      livesSaved: donor.livesSaved || 0,
    }));

    res.status(200).json(donorsWithStatus);
  } catch (error) {
    console.error("Backend Error:", error);
    res.status(500).json([]);
  }
};
