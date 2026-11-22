const BloodBank = require("../../models/bankModel");
const Hospital = require("../../models/hospitalModel");
const Ambulance = require("../../models/ambulanceModel");
const NGO = require("../../models/ngoModel");
const { cached } = require("../../utils/ttlCache");
const { DIRECTORY_CACHE_MS } = require("../../utils/directoryList");

// Tiny payload for the Directories main screen ("N listed" under each category card):
// counts only, same visibility rules as the listing endpoints, shared 60s cache.
const getDirectoryCounts = async (req, res) => {
  try {
    const counts = await cached("directory:counts", DIRECTORY_CACHE_MS, async () => {
      const [bloodbanks, hospitals, ambulances, ngos] = await Promise.all([
        BloodBank.countDocuments({ isVerified: true }),
        Hospital.countDocuments({ isVerified: true }),
        Ambulance.countDocuments({ isVerified: true }),
        NGO.countDocuments({ isVerified: true, archived: { $ne: true } }),
      ]);
      return { bloodbanks, hospitals, ambulances, ngos };
    });
    res.status(200).json({ success: true, data: counts });
  } catch (err) {
    res.status(500).json({ success: false, message: "Server Error: Unable to fetch directory counts." });
  }
};

module.exports = { getDirectoryCounts };
