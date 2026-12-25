const { listDirectory } = require("../../utils/directoryList");
const BloodBank = require("../../models/bankModel");
const mongoose = require("mongoose");
const { PUBLIC_LISTING_FILTER, publicListing } = require("../../services/organizations/listing");
const { withDistance } = require("../../utils/geo");

// Public directory of verified blood banks. Pagination, search and
// distance handling are shared across all four directories (utils/directoryList.js).
const getBloodBanks = async (req, res) => {
  try {
    await listDirectory({
      Model: BloodBank,
      key: "bloodbanks",
      baseFilter: { ...PUBLIC_LISTING_FILTER },
      req,
      res,
      supportsStock: true,
      toPublic: publicListing,
    });
  } catch (err) {
    console.error("Error fetching bloodbanks directory:", err);
    res.status(500).json({
      success: false,
      message: "Server Error: Unable to fetch bloodbanks directory data.",
      error: err.message,
    });
  }
};

// One public blood bank, with the organization's other public branches (F7). Used by
// links from notifications and reservations. Hidden listings answer 404.
const getBloodBank = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: "Blood bank not found." });
    const bank = await BloodBank.findOne({ _id: req.params.id, ...PUBLIC_LISTING_FILTER }).lean();
    if (!bank) return res.status(404).json({ success: false, message: "Blood bank not found." });
    const others = await BloodBank.find({ organizationId: bank.organizationId, _id: { $ne: bank._id }, ...PUBLIC_LISTING_FILTER })
      .select("name addressDetails location stock stockUpdatedAt open24h openMinutes closeMinutes phone")
      .lean();
    const coords = req.query && req.query.lat !== undefined ? { lat: req.query.lat, lng: req.query.lng } : {};
    const [one] = withDistance([bank], coords);
    res.json({ success: true, data: publicListing(one), otherBranches: withDistance(others, coords).map(publicListing) });
  } catch (err) {
    console.error("Error fetching blood bank:", err);
    res.status(500).json({ success: false, message: "Server Error: Unable to fetch this blood bank." });
  }
};

module.exports = { getBloodBanks, getBloodBank };
