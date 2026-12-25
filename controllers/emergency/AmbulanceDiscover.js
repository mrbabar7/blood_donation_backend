const { listDirectory } = require("../../utils/directoryList");
const Ambulance = require("../../models/ambulanceModel");
const { PUBLIC_LISTING_FILTER, publicListing } = require("../../services/organizations/listing");

// Public directory of verified ambulance services. Pagination, search and
// distance handling are shared across all four directories (utils/directoryList.js).
const getAmbulances = async (req, res) => {
  try {
    await listDirectory({
      Model: Ambulance,
      key: "ambulances",
      baseFilter: { ...PUBLIC_LISTING_FILTER },
      req,
      res,
      toPublic: publicListing,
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
