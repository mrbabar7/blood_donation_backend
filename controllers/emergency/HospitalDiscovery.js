const { listDirectory } = require("../../utils/directoryList");
const Hospital = require("../../models/hospitalModel");

// Public directory — must only show admin-verified listings. Pagination, search and
// distance handling are shared across all four directories (utils/directoryList.js).
const getHospitals = async (req, res) => {
  try {
    await listDirectory({
      Model: Hospital,
      key: "hospitals",
      baseFilter: { isVerified: true },
      req,
      res,
    });
  } catch (err) {
    console.error("Error fetching hospitals directory:", err);
    res.status(500).json({
      success: false,
      message: "Server Error: Unable to fetch hospitals directory data.",
      error: err.message,
    });
  }
};

module.exports = { getHospitals };
