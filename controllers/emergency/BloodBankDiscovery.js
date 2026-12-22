const { listDirectory } = require("../../utils/directoryList");
const BloodBank = require("../../models/bankModel");
const { PUBLIC_BLOOD_BANK_FILTER } = require("../../services/organizations/listing");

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

module.exports = { getBloodBanks };
