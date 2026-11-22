const { listDirectory } = require("../../utils/directoryList");
const BloodBank = require("../../models/bankModel");

// Public directory — must only show admin-verified listings. Pagination, search and
// distance handling are shared across all four directories (utils/directoryList.js).
const getBloodBanks = async (req, res) => {
  try {
    await listDirectory({
      Model: BloodBank,
      key: "bloodbanks",
      baseFilter: { isVerified: true },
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
