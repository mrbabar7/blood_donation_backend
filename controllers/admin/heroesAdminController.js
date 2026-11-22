// Extra "Our Heroes" management for the dashboard: stats, manual ordering, bulk actions, duplicate.
// Mounted on routes/ourHeroesRouter.js behind protectAdmin + MANAGE_CONTENT.
const mongoose = require("mongoose");
const OurHero = require("../../models/ourHeroModel");
const { writeAuditLog } = require("./auditLogController");
const { deleteStoredImage } = require("../../utils/imageUpload");

const isId = (v) => mongoose.isValidObjectId(v) && String(new mongoose.Types.ObjectId(v)) === String(v);
const audit = (req, action) => writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action, category: "content" }).catch(() => {});

// GET /our-heroes/admin/stats
exports.stats = async (req, res) => {
  try {
    const [total, active, featured, byCat] = await Promise.all([
      OurHero.countDocuments(),
      OurHero.countDocuments({ isActive: true }),
      OurHero.countDocuments({ isFeatured: true }),
      OurHero.aggregate([{ $group: { _id: "$category", n: { $sum: 1 } } }]),
    ]);
    const categories = {};
    byCat.forEach((c) => { categories[c._id || "uncategorised"] = c.n; });
    res.status(200).json({ success: true, stats: { total, active, hidden: total - active, featured, categories } });
  } catch (error) {
    res.status(500).json({ success: false, message: "Server error loading hero stats." });
  }
};

// POST /our-heroes/admin/reorder  { ids: [heroId, ...] }  — the full list, in the desired order.
exports.reorder = async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];
    if (!ids.length || ids.length > 1000 || !ids.every(isId) || new Set(ids).size !== ids.length) {
      return res.status(400).json({ success: false, message: "Send a list of unique, valid hero ids." });
    }
    await OurHero.bulkWrite(ids.map((id, i) => ({ updateOne: { filter: { _id: id }, update: { $set: { sortOrder: i + 1 } } } })));
    await audit(req, `Reordered heroes (${ids.length})`);
    res.status(200).json({ success: true });
  } catch (error) {
    console.error("reorderHeroes error:", error);
    res.status(500).json({ success: false, message: "Server error reordering heroes." });
  }
};

// POST /our-heroes/admin/bulk  { ids, action: activate|deactivate|feature|unfeature|delete }
exports.bulk = async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];
    const action = String(req.body.action || "");
    if (!ids.length || ids.length > 200 || !ids.every(isId)) return res.status(400).json({ success: false, message: "Select between 1 and 200 heroes." });
    const filter = { _id: { $in: ids } };
    let affected = 0;
    if (action === "delete") {
      const docs = await OurHero.find(filter).select("imageUrl name").lean();
      const r = await OurHero.deleteMany(filter);
      affected = r.deletedCount || 0;
      await Promise.all(docs.map((d) => (d.imageUrl ? deleteStoredImage(d.imageUrl).catch(() => {}) : null)));
    } else {
      const set = { activate: { isActive: true }, deactivate: { isActive: false }, feature: { isFeatured: true }, unfeature: { isFeatured: false } }[action];
      if (!set) return res.status(400).json({ success: false, message: "Unknown bulk action." });
      const r = await OurHero.updateMany(filter, { $set: set });
      affected = r.modifiedCount ?? r.nModified ?? 0;
    }
    await audit(req, `Bulk ${action} on ${ids.length} hero(es)`);
    res.status(200).json({ success: true, affected });
  } catch (error) {
    console.error("bulkHeroes error:", error);
    res.status(500).json({ success: false, message: "Server error applying the bulk action." });
  }
};

// POST /our-heroes/:id/feature  { isFeatured }
exports.setFeatured = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid hero id." });
    const isFeatured = req.body && req.body.isFeatured !== undefined ? !!req.body.isFeatured : undefined;
    const hero = await OurHero.findById(req.params.id);
    if (!hero) return res.status(404).json({ success: false, message: "Hero not found." });
    hero.isFeatured = isFeatured === undefined ? !hero.isFeatured : isFeatured;
    await hero.save();
    await audit(req, `${hero.isFeatured ? "Featured" : "Unfeatured"} hero: ${hero.name}`);
    res.status(200).json({ success: true, hero });
  } catch (error) {
    res.status(500).json({ success: false, message: "Server error updating hero." });
  }
};
