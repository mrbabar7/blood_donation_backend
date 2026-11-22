const { listDirectory } = require("../../utils/directoryList");
const ngoModel = require("../../models/ngoModel");

// Public directory — must only show admin-verified listings. Pagination, search and
// distance handling are shared across all four directories (utils/directoryList.js).
const getNgo = async (req, res) => {
  try {
    await listDirectory({
      Model: ngoModel,
      key: "ngos",
      baseFilter: { isVerified: true, archived: { $ne: true } },
      req,
      res,
    });
  } catch (err) {
    console.error("Error fetching ngos directory:", err);
    res.status(500).json({
      success: false,
      message: "Server Error: Unable to fetch ngos directory data.",
      error: err.message,
    });
  }
};

module.exports = { getNgo };
