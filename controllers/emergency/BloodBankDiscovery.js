const { listDirectory } = require("../../utils/directoryList");
const BloodBank = require("../../models/bankModel");
const mongoose = require("mongoose");
const { PUBLIC_LISTING_FILTER } = require("../../services/organizations/listing");
const { withDistance } = require("../../utils/geo");
const finder = require("../../services/bloodBank/finder");

// Public directory of verified blood banks. Pagination, search and
// distance handling are shared with the other directories (utils/directoryList.js).
//   bloodGroup, component : banks to try for that blood (see services/bloodBank/finder.js)
//   openNow=1             : open at this moment
const getBloodBanks = async (req, res) => {
  try {
    const extraAnd = await finder.filters(req.query);
    await listDirectory({
      Model: BloodBank,
      key: "bloodbanks",
      baseFilter: { ...PUBLIC_LISTING_FILTER },
      req,
      res,
      extraAnd,
      toPublic: (l) => finder.view(l, req.query),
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
// links from notifications. Hidden listings answer 404.
const getBloodBank = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: "Blood bank not found." });
    const bank = await BloodBank.findOne({ _id: req.params.id, ...PUBLIC_LISTING_FILTER }).lean();
    if (!bank) return res.status(404).json({ success: false, message: "Blood bank not found." });
    // The organization comes last: the public filter has a condition on the same field.
    const others = await BloodBank.find({ ...PUBLIC_LISTING_FILTER, organizationId: bank.organizationId, _id: { $ne: bank._id } })
      .select("name addressDetails location stock levels stockUpdatedAt open24h openMinutes closeMinutes operatingDays phone branchId")
      .lean();
    const coords = req.query && req.query.lat !== undefined ? { lat: req.query.lat, lng: req.query.lng } : {};
    const [one] = withDistance([bank], coords);
    res.json({
      success: true,
      data: { ...finder.view(one), services: await finder.services(bank.branchId) },
      otherBranches: withDistance(others, coords).map((l) => finder.view(l)),
    });
  } catch (err) {
    console.error("Error fetching blood bank:", err);
    res.status(500).json({ success: false, message: "Server Error: Unable to fetch this blood bank." });
  }
};

module.exports = { getBloodBanks, getBloodBank };
