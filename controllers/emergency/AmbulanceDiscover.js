const { listDirectory } = require("../../utils/directoryList");
const Ambulance = require("../../models/ambulanceModel");

// Public directory — must only show admin-verified listings. Pagination, search and
// distance handling are shared across all four directories (utils/directoryList.js).
const getAmbulances = async (req, res) => {
  try {
    await listDirectory({
      Model: Ambulance,
      key: "ambulances",
      baseFilter: { isVerified: true },
      req,
      res,
    });
  } catch (err) {
    console.error("Error fetching ambulances directory:", err);
    res.status(500).json({
      success: false,
      message: "Server Error: Unable to fetch ambulances directory data.",
      error: err.message,
    });
  }
};

module.exports = { getAmbulances };
