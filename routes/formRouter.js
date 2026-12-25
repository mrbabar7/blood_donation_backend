const express = require("express");
const router = express.Router();
const { getHospitals } = require("../controllers/emergency/HospitalDiscovery");
const {
  getBloodBanks,
  getBloodBank,
} = require("../controllers/emergency/BloodBankDiscovery");
const { getAmbulances } = require("../controllers/emergency/AmbulanceDiscover");
const { getDirectoryCounts } = require("../controllers/emergency/DirectoryCounts");

// Public directories of verified organizations. Organizations register and manage their
// listing through routes/organizationRouter.js.
router.get("/directory-counts", getDirectoryCounts);
router.get("/hospitals", getHospitals);
router.get("/bloodbanks", getBloodBanks);
router.get("/bloodbanks/:id", getBloodBank);
router.get("/ambulances", getAmbulances);
module.exports = router;
