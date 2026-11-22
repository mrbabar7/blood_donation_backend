const mongoose = require("mongoose");
const Review = require("../../models/reviewModel");
const StaticPage = require("../../models/staticPageModel");
const Announcement = require("../../models/announcementModel");
const OurHero = require("../../models/ourHeroModel");
const { writeAuditLog } = require("./auditLogController");

const isId = (v) => mongoose.isValidObjectId(v);

// GET /admin/reviews?status=all|published|hidden&rating=&page=&limit=
exports.listReviews = async (req, res) => {
  try {
    const { status = "all", rating } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const filter = {};
    if (status === "published") filter.isPublished = true;
    if (status === "hidden") filter.isPublished = false;
    if (rating && Number(rating) >= 1 && Number(rating) <= 5) filter.rating = Number(rating);

    const [reviews, total, agg] = await Promise.all([
      Review.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Review.countDocuments(filter),
      Review.aggregate([{ $group: { _id: null, avg: { $avg: "$rating" }, n: { $sum: 1 }, hidden: { $sum: { $cond: ["$isPublished", 0, 1] } } } }]),
    ]);
    res.status(200).json({
      success: true,
      reviews,
      summary: { total: agg[0]?.n || 0, average: agg[0] ? Math.round(agg[0].avg * 10) / 10 : null, hidden: agg[0]?.hidden || 0 },
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit) || 1, total },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// PATCH /admin/reviews/:id/publish  { isPublished }
exports.setReviewPublished = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const isPublished = !!req.body.isPublished;
    const review = await Review.findByIdAndUpdate(req.params.id, { $set: { isPublished } }, { new: true });
    if (!review) return res.status(404).json({ success: false, message: "Review not found." });
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `${isPublished ? "Published" : "Hid"} a review by ${review.name}`, category: "content" });
    res.status(200).json({ success: true, review });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// DELETE /admin/reviews/:id
exports.deleteReview = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const review = await Review.findByIdAndDelete(req.params.id);
    if (!review) return res.status(404).json({ success: false, message: "Review not found." });
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Deleted a review by ${review.name}`, category: "content" });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/content/overview — counts for the Content hub cards.
exports.getOverview = async (req, res) => {
  try {
    const now = new Date();
    const [pages, announcements, liveAnnouncements, heroes, activeHeroes, reviews, hiddenReviews] = await Promise.all([
      StaticPage.countDocuments(),
      Announcement.countDocuments(),
      Announcement.countDocuments({
        isActive: true,
        $and: [
          { $or: [{ startDate: null }, { startDate: { $lte: now } }] },
          { $or: [{ endDate: null }, { endDate: { $gte: now } }] },
        ],
      }),
      OurHero.countDocuments(),
      OurHero.countDocuments({ isActive: true }),
      Review.countDocuments(),
      Review.countDocuments({ isPublished: false }),
    ]);
    res.status(200).json({ success: true, overview: { pages, announcements, liveAnnouncements, heroes, activeHeroes, reviews, hiddenReviews } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
