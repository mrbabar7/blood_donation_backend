const PlatformSettings = require("../models/platformSettingsModel");

// GET /app-config — PUBLIC. Only values that are safe and useful for the app to
// read at launch (version gate, maintenance banner, support contact details).
// No admin/security settings are ever included.
exports.getAppConfig = async (req, res) => {
  try {
    const s = (await PlatformSettings.findOne().lean()) || {};
    res.status(200).json({
      success: true,
      config: {
        maintenanceMode: !!s.maintenanceMode,
        maintenanceMessage: s.maintenanceMessage || "",
        minAppVersion: s.minAppVersion || "",
        latestAppVersion: s.latestAppVersion || "",
        forceUpdate: !!s.forceUpdate,
        appStoreUrl: s.appStoreUrl || "",
        playStoreUrl: s.playStoreUrl || "",
        supportEmail: s.supportEmail || "",
        supportPhone: s.supportPhone || "",
        supportHours: s.supportHours || "",
        emergencyHelpline: s.emergencyHelpline || "",
        supportChatEnabled: s.supportChatEnabled !== false,
        supportCallsEnabled: s.supportCallsEnabled !== false,
        defaultLanguage: s.defaultLanguage || "en",
        reviewsEnabled: s.reviewsEnabled !== false,
        reviewsRequireApproval: !!s.reviewsRequireApproval,
        heroesEnabled: s.heroesEnabled !== false,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
