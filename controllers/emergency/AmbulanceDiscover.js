const { listDirectory } = require("../../utils/directoryList");
const Ambulance = require("../../models/ambulanceModel");
const { publicAmbulance } = require("../../services/organizations/listing");

// Public directory — must only show admin-verified listings. Pagination, search and
// distance handling are shared across all four directories (utils/directoryList.js).
// `bookable=1` lists only verified ambulance services that take requests in the app.
const getAmbulances = async (req, res) => {
  try {
    const bookable = req.query && req.query.bookable === "1";
    await listDirectory({
      Model: Ambulance,
      key: bookable ? "ambulances:bookable" : "ambulances",
      baseFilter: bookable ? { isVerified: true, organizationId: { $ne: null } } : { isVerified: true },
      req,
      res,
      toPublic: publicAmbulance,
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
