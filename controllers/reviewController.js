const Review = require("../models/reviewModel");
const { ensureReviewIndexes, ensureReviewListIndex } = require("../models/reviewModel");
const mongoose = require("mongoose");

const ROLES = ["donor", "seeker", "hospital"];

// Pulls and validates the editable review fields. Returns { error } or { value }.
function parseReviewBody(body = {}, { partial = false } = {}) {
  const value = {};

  if (body.rating !== undefined || !partial) {
    const rating = Number(body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return { error: "Please choose a rating from 1 to 5." };
    }
    value.rating = rating;
  }

  if (body.comment !== undefined || !partial) {
    const comment = typeof body.comment === "string" ? body.comment.trim() : "";
    if (!comment) return { error: "Please add a rating and a comment." };
    if (comment.length > 500) return { error: "Comment must be 500 characters or fewer." };
    value.comment = comment;
  }

  if (typeof body.city === "string") value.city = body.city.trim();
  if (ROLES.includes(body.role)) value.role = body.role;

  return { value };
}

const userIdOf = (req) => req.user.id || req.user._id;

// Community controls from the dashboard (App control). Cached for 15 s; fails open to the legacy
// behaviour (reviews on, instant publish) if settings can't be read.
let reviewSettingsCache = { v: { enabled: true, requireApproval: false }, at: 0 };
const getReviewSettings = async () => {
  if (Date.now() - reviewSettingsCache.at < 15000) return reviewSettingsCache.v;
  try {
    const s = await require("../models/platformSettingsModel").findOne().select("reviewsEnabled reviewsRequireApproval").lean();
    reviewSettingsCache = { v: { enabled: !s || s.reviewsEnabled !== false, requireApproval: !!(s && s.reviewsRequireApproval) }, at: Date.now() };
  } catch (_) {
    reviewSettingsCache = { v: reviewSettingsCache.v, at: Date.now() };
  }
  return reviewSettingsCache.v;
};
exports.clearReviewSettingsCache = () => { reviewSettingsCache.at = 0; };

// Tells staff a review needs (or got) attention. Fire-and-forget.
const tellAdmins = (review, { edited = false } = {}) => {
  try {
    const stars = "★".repeat(review.rating) + "☆".repeat(5 - review.rating);
    require("../services/adminNotificationService").notifyAdmins({
      type: edited ? "review_edited" : "review_new",
      category: "reviews",
      severity: review.moderationStatus === "pending" ? "warning" : "info",
      title: `${edited ? "Review edited" : "New review"} from ${review.name} (${stars})`,
      message: review.moderationStatus === "pending" ? `Waiting for approval — ${String(review.comment).slice(0, 120)}` : String(review.comment).slice(0, 140),
      link: "/content?tab=reviews",
      meta: { reviewId: String(review._id) },
      email: review.moderationStatus === "pending",
    });
  } catch (_) {}
};

// GET /reviews — public, feeds the guest-facing "What people are saying" section
// and the Reviews & Ratings screen.
// - Without `limit`: unchanged legacy response (latest 50 + summary).
// - With `limit` (1-30): stable cursor pagination, newest first (createdAt desc, _id
//   desc). The first page (no cursor) also returns the summary over ALL published
//   reviews: avgRating, count and per-star distribution.
const MAX_REVIEW_PAGE = 30;

const encodeReviewCursor = (r) =>
  Buffer.from(JSON.stringify({ c: new Date(r.createdAt).getTime(), i: String(r._id) })).toString("base64url");

const decodeReviewCursor = (raw) => {
  try {
    const o = JSON.parse(Buffer.from(String(raw), "base64url").toString("utf8"));
    if (!Number.isFinite(o.c) || !mongoose.isValidObjectId(o.i)) return null;
    return { c: new Date(o.c), i: new mongoose.Types.ObjectId(o.i) };
  } catch {
    return null;
  }
};

async function reviewSummary() {
  const rows = await Review.aggregate([
    { $match: { isPublished: true } },
    { $group: { _id: { $round: ["$rating", 0] }, n: { $sum: 1 }, sum: { $sum: "$rating" } } },
  ]);
  let count = 0;
  let sum = 0;
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const r of rows) {
    count += r.n;
    sum += r.sum;
    if (distribution[r._id] !== undefined) distribution[r._id] += r.n;
  }
  return { count, avgRating: count > 0 ? Number((sum / count).toFixed(1)) : 0, distribution };
}

exports.getReviews = async (req, res) => {
  try {
    if (req.query.limit === undefined) {
      const reviews = await Review.find({ isPublished: true }).sort({ createdAt: -1 }).limit(50);
      const count = reviews.length;
      const avgRating = count > 0 ? reviews.reduce((s, r) => s + r.rating, 0) / count : 0;
      return res.status(200).json({ success: true, reviews, avgRating: Number(avgRating.toFixed(1)), count });
    }

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 12, 1), MAX_REVIEW_PAGE);
    const filter = { isPublished: true };
    if (req.query.cursor) {
      const cur = decodeReviewCursor(req.query.cursor);
      if (!cur) return res.status(400).json({ success: false, message: "Invalid cursor." });
      filter.$or = [{ createdAt: { $lt: cur.c } }, { createdAt: cur.c, _id: { $lt: cur.i } }];
    }

    ensureReviewListIndex();
    const [rows, summary] = await Promise.all([
      Review.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit + 1),
      req.query.cursor ? Promise.resolve(null) : reviewSummary(),
    ]);
    const hasMore = rows.length > limit;
    const reviews = hasMore ? rows.slice(0, limit) : rows;

    res.status(200).json({
      success: true,
      reviews,
      hasMore,
      nextCursor: hasMore ? encodeReviewCursor(reviews[reviews.length - 1]) : null,
      ...(summary || {}),
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /reviews/mine — authenticated. The caller's own review (or null), whether or
// not it is currently in the public top-50 list, so the app can show the
// "Your Review" card instead of the posting form.
exports.getMyReview = async (req, res) => {
  try {
    const review = await Review.findOne({ userId: userIdOf(req) });
    res.status(200).json({ success: true, review: review || null });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /reviews — authenticated. Strictly one review per account: if the account
// already has one this is rejected with 409 (use PUT /reviews/mine to change it).
// The unique { userId } index makes this hold even when two requests race.
exports.submitReview = async (req, res) => {
  try {
    const userId = userIdOf(req);
    const parsed = parseReviewBody(req.body);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });

    const rs = await getReviewSettings();
    if (!rs.enabled) {
      return res.status(403).json({ success: false, code: "REVIEWS_DISABLED", message: "Reviews are temporarily turned off." });
    }

    await ensureReviewIndexes();

    const existing = await Review.findOne({ userId });
    if (existing) {
      return res.status(409).json({
        success: false,
        code: "REVIEW_EXISTS",
        message: "You have already posted a review. You can edit or delete it instead.",
        review: existing,
      });
    }

    try {
      const review = await Review.create({
        userId,
        name: req.user.name,
        city: "",
        role: "donor",
        ...parsed.value,
        // With "Require approval" on, the review waits for a moderator before it is public.
        ...(rs.requireApproval ? { isPublished: false, moderationStatus: "pending" } : {}),
      });
      tellAdmins(review);
      return res.status(201).json({ success: true, review });
    } catch (err) {
      // Lost a race against a parallel create from the same account.
      if (err && err.code === 11000) {
        const review = await Review.findOne({ userId });
        return res.status(409).json({
          success: false,
          code: "REVIEW_EXISTS",
          message: "You have already posted a review. You can edit or delete it instead.",
          review,
        });
      }
      throw err;
    }
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// PUT /reviews/mine — authenticated. Edits the caller's own review in place
// (never creates a record, never touches anyone else's).
exports.updateMyReview = async (req, res) => {
  try {
    const parsed = parseReviewBody(req.body, { partial: true });
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    if (Object.keys(parsed.value).length === 0) {
      return res.status(400).json({ success: false, message: "Nothing to update." });
    }

    const update = { ...parsed.value };
    const rs = await getReviewSettings();
    // With approval on, changed wording goes back to the moderator — otherwise an approved review could
    // be edited into something that was never checked.
    if (rs.requireApproval) {
      const current = await Review.findOne({ userId: userIdOf(req) }).select("comment moderationStatus").lean();
      const wordsChanged = parsed.value.comment !== undefined && current && parsed.value.comment !== current.comment;
      if (current && (wordsChanged || current.moderationStatus === "rejected")) {
        Object.assign(update, { isPublished: false, moderationStatus: "pending", rejectionReason: "" });
      }
    }
    const review = await Review.findOneAndUpdate(
      { userId: userIdOf(req) },
      { $set: update },
      { new: true, runValidators: true }
    );
    if (!review) {
      return res.status(404).json({ success: false, message: "You haven't posted a review yet." });
    }
    if (review.moderationStatus === "pending") tellAdmins(review, { edited: true });
    res.status(200).json({ success: true, review });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// DELETE /reviews/mine — authenticated. Removes only the caller's own review.
exports.deleteMyReview = async (req, res) => {
  try {
    const result = await Review.deleteOne({ userId: userIdOf(req) });
    if (result.deletedCount === 0) {
      return res.status(404).json({ success: false, message: "You haven't posted a review yet." });
    }
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
