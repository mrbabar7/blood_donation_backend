const { listDirectory } = require("../../utils/directoryList");
const Hospital = require("../../models/hospitalModel");
const { publicHospital } = require("../../services/organizations/listing");
const cat = require("../../services/organizations/hospitalCatalogue");

// Public directory — must only show admin-verified listings. Pagination, search and
// distance handling are shared across all four directories (utils/directoryList.js).
// Hospital filters (paginated mode):
//   bookable=1      only verified hospitals that take patient requests in the app
//   service=mri     offers that service (catalogue key)
//   department=...  has that department
//   bed=icu         reports at least one free bed of that type
const getHospitals = async (req, res) => {
  try {
    const q = req.query || {};
    const bookable = q.bookable === "1";
    const extraAnd = [];
    if (typeof q.service === "string" && Object.prototype.hasOwnProperty.call(cat.SERVICES, q.service)) {
      extraAnd.push(bookable ? { requestableServiceKeys: q.service } : { serviceKeys: q.service });
    }
    if (typeof q.department === "string" && Object.prototype.hasOwnProperty.call(cat.DEPARTMENTS, q.department)) extraAnd.push({ departmentKeys: q.department });
    if (typeof q.bed === "string" && Object.prototype.hasOwnProperty.call(cat.BEDS, q.bed)) extraAnd.push({ [`bedsFree.${q.bed}`]: { $gt: 0 } });
    await listDirectory({
      Model: Hospital,
      key: bookable ? "hospitals:bookable" : "hospitals",
      baseFilter: bookable ? { isVerified: true, organizationId: { $ne: null } } : { isVerified: true },
      req,
      res,
      toPublic: publicHospital,
      extraAnd,
    });
  } catch (err) {
    console.error("Error fetching hospitals directory:", err);
    res.status(500).json({
      success: false,
      message: "Server Error: Unable to fetch hospitals directory data.",
    });
  }
};

module.exports = { getHospitals };
