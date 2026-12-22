const { listDirectory } = require("../../utils/directoryList");
const BloodBank = require("../../models/bankModel");
const mongoose = require("mongoose");
const { PUBLIC_BLOOD_BANK_FILTER, publicBloodBank } = require("../../services/organizations/listing");
const { withDistance } = require("../../utils/geo");

// Public directory: only blood banks that passed the blood bank review (F2). Legacy
// listings from the old form stay hidden (services/organizations/listing.js). Pagination, search and
// distance handling are shared across all four directories (utils/directoryList.js).
const getBloodBanks = async (req, res) => {
  try {
    await listDirectory({
      Model: BloodBank,
      key: "bloodbanks",
      baseFilter: { ...PUBLIC_BLOOD_BANK_FILTER },
      req,
      res,
      supportsStock: true,
      toPublic: publicBloodBank,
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
    const bank = await BloodBank.findOne({ _id: req.params.id, ...PUBLIC_BLOOD_BANK_FILTER }).lean();
    if (!bank) return res.status(404).json({ success: false, message: "Blood bank not found." });
    const others = await BloodBank.find({ organizationId: bank.organizationId, _id: { $ne: bank._id }, ...PUBLIC_BLOOD_BANK_FILTER })
      .select("name addressDetails location stock stockUpdatedAt open24h openMinutes closeMinutes phone")
      .lean();
    const coords = req.query && req.query.lat !== undefined ? { lat: req.query.lat, lng: req.query.lng } : {};
    const [one] = withDistance([bank], coords);
    res.json({ success: true, data: publicBloodBank(one), otherBranches: withDistance(others, coords).map(publicBloodBank) });
  } catch (err) {
    console.error("Error fetching blood bank:", err);
    res.status(500).json({ success: false, message: "Server Error: Unable to fetch this blood bank." });
  }
};

module.exports = { getBloodBanks, getBloodBank };
