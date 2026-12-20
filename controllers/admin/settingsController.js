const PlatformSettings = require("../../models/platformSettingsModel");
const { writeAuditLog } = require("./auditLogController");

async function getSingleton() {
  let doc = await PlatformSettings.findOne();
  if (!doc) doc = await PlatformSettings.create({});
  return doc;
}

exports.getSettings = async (req, res) => {
  try {
    const settings = await getSingleton();
    res.status(200).json({ success: true, settings });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateSettings = async (req, res) => {
  try {
    const settings = await getSingleton();
    // Only fields that exist on the schema, never Mongo internals.
    const allowed = Object.keys(PlatformSettings.schema.paths).filter((k) => !k.startsWith("_") && k !== "createdAt" && k !== "updatedAt");
    const patch = {};
    allowed.forEach((k) => { if (req.body && req.body[k] !== undefined) patch[k] = req.body[k]; });
    Object.assign(settings, patch);
    await settings.save();
    try { require("../../middlewares/maintenanceMiddleware").clearCache(); } catch (_) {}
    try { require("../../utils/adminAuthCache").bustSettings(); } catch (_) {}
    try { require("../ourHeroesController").clearHeroesEnabledCache(); } catch (_) {}
    try { require("../reviewController").clearReviewSettingsCache(); } catch (_) {}
    try { require("../../middlewares/requestActionVersionGate").clearCache(); } catch (_) {}
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Updated platform settings (${Object.keys(patch).join(", ") || "no changes"})`, category: "platform" });
    res.status(200).json({ success: true, settings });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
