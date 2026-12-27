// GET /admin/community/overview — one read-only snapshot for the dashboard's Community hub:
// the parts of the app that are about people and trust (reviews, Our Heroes, organisation
// registrations, member growth) plus a mixed "recent activity" feed. Real aggregations only.
const Review = require("../../models/reviewModel");
const OurHero = require("../../models/ourHeroModel");
const User = require("../../models/userMode");
const { Donor } = require("../../models/formModel");
const Hospital = require("../../models/hospitalModel");
const BloodBank = require("../../models/bankModel");
const Ambulance = require("../../models/ambulanceModel");
const OrganizationApplication = require("../../models/organizationApplicationModel");
const PlatformSettings = require("../../models/platformSettingsModel");
const oldRecords = require("../../services/bloodBank/oldRecords");

const ORGS = {
  bloodbanks: { Model: BloodBank, type: "bloodbank", link: "/blood-banks" },
  hospitals: { Model: Hospital, type: "hospital", link: "/hospital-services" },
  ambulances: { Model: Ambulance, type: "ambulance", link: "/ambulance-services" },
};
const day = 24 * 3600 * 1000;

exports.getOverview = async (req, res) => {
  try {
    const now = Date.now();
    const LISTED = { organizationId: { $ne: null, $nin: await oldRecords.ids() } };
    const d7 = new Date(now - 7 * day), d30 = new Date(now - 30 * day), d56 = new Date(now - 56 * day);

    const [settings, reviewAgg, heroAgg, heroCats, users, newUsers7, newUsers30, donors, newDonors30, weekly, orgCounts, recentReviews, recentHeroes, recentOrgs] = await Promise.all([
      PlatformSettings.findOne().select("reviewsEnabled reviewsRequireApproval heroesEnabled").lean(),
      Review.aggregate([{ $group: {
        _id: null, total: { $sum: 1 }, avg: { $avg: "$rating" },
        pending: { $sum: { $cond: [{ $eq: ["$moderationStatus", "pending"] }, 1, 0] } },
        published: { $sum: { $cond: ["$isPublished", 1, 0] } },
        replied: { $sum: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ["$adminReply.text", ""] } }, 0] }, 1, 0] } },
        new7: { $sum: { $cond: [{ $gte: ["$createdAt", d7] }, 1, 0] } },
        low: { $sum: { $cond: [{ $lte: ["$rating", 2] }, 1, 0] } },
      } }]),
      OurHero.aggregate([{ $group: { _id: null, total: { $sum: 1 }, active: { $sum: { $cond: ["$isActive", 1, 0] } }, featured: { $sum: { $cond: ["$isFeatured", 1, 0] } } } }]),
      OurHero.aggregate([{ $group: { _id: "$category", n: { $sum: 1 } } }]),
      User.estimatedDocumentCount(),
      User.countDocuments({ createdAt: { $gte: d7 } }),
      User.countDocuments({ createdAt: { $gte: d30 } }),
      Donor.estimatedDocumentCount(),
      Donor.countDocuments({ createdAt: { $gte: d30 } }),
      User.aggregate([
        { $match: { createdAt: { $gte: d56 } } },
        { $group: { _id: { $dateToString: { format: "%G-W%V", date: "$createdAt" } }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]),
      Promise.all(Object.entries(ORGS).map(async ([key, { Model, type }]) => {
        const [total, pending, verified] = await Promise.all([
          Model.countDocuments(LISTED),
          OrganizationApplication.countDocuments({ type, status: "submitted", $nor: [oldRecords.OLD_APPLICATIONS] }),
          Model.countDocuments({ ...LISTED, isVerified: true }),
        ]);
        return [key, { total, pending, verified }];
      })),
      Review.find().sort({ createdAt: -1 }).limit(5).select("name rating comment moderationStatus isPublished createdAt").lean(),
      OurHero.find().sort({ createdAt: -1 }).limit(3).select("name isActive isFeatured createdAt").lean(),
      Promise.all(Object.entries(ORGS).map(([key, { Model, link }]) => Model.find(LISTED).sort({ createdAt: -1 }).limit(3).select("name isVerified createdAt").lean().then((rows) => rows.map((r) => ({ ...r, kind: key, link }))))),
    ]);

    const r = reviewAgg[0] || {}, h = heroAgg[0] || {};
    const activity = [
      ...recentReviews.map((x) => ({ kind: "review", title: `${x.name} left a ${x.rating}★ review`, sub: String(x.comment || "").slice(0, 90), status: x.moderationStatus || "approved", at: x.createdAt, link: "/content?tab=reviews" })),
      ...recentHeroes.map((x) => ({ kind: "hero", title: `Hero added: ${x.name}`, sub: x.isFeatured ? "Featured" : x.isActive ? "Visible" : "Hidden", at: x.createdAt, link: "/content?tab=heroes" })),
      ...recentOrgs.flat().map((x) => ({ kind: "org", title: `${x.name} is listed`, sub: `${x.kind} · ${x.isVerified ? "verified" : "hidden"}`, at: x.createdAt, link: x.link })),
    ].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 12);

    res.status(200).json({
      success: true,
      overview: {
        controls: { reviewsEnabled: !settings || settings.reviewsEnabled !== false, reviewsRequireApproval: !!(settings && settings.reviewsRequireApproval), heroesEnabled: !settings || settings.heroesEnabled !== false },
        reviews: { total: r.total || 0, average: r.total ? Math.round(r.avg * 10) / 10 : null, pending: r.pending || 0, published: r.published || 0, replied: r.replied || 0, new7: r.new7 || 0, low: r.low || 0 },
        heroes: { total: h.total || 0, active: h.active || 0, featured: h.featured || 0, categories: Object.fromEntries(heroCats.map((c) => [c._id || "uncategorised", c.n])) },
        members: { users, newUsers7, newUsers30, donors, newDonors30, weekly: weekly.map((w) => ({ week: w._id, count: w.count })) },
        organisations: Object.fromEntries(orgCounts),
        activity,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
