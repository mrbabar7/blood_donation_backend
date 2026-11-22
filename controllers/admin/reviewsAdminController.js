// Full review moderation for the dashboard (Content > Reviews):
// list/filter/search, approve, reject (with reason), edit wording, public reply, hide/publish, delete, bulk.
// Customers are told about the outcome in-app (+ email via the template system).
// Replaces the simple handlers in contentController for these routes; their response shape is a superset.
const mongoose = require("mongoose");
const Review = require("../../models/reviewModel");
const { writeAuditLog } = require("./auditLogController");

const isId = (v) => mongoose.isValidObjectId(v);
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stripTags = (v) => String(v ?? "").replace(/<[^>]*>/g, " ").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
const audit = (req, action) => writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action, category: "content" });
const fail = (res, code, message) => res.status(code).json({ success: false, message });

// ---- customer messaging ------------------------------------------------------
// In-app text uses the app's "<urdu>\n<english>" convention.
const MSG = {
  approved: { title: "Your review is live", ur: "آپ کا تبصرہ منظور ہو گیا ہے اور اب سب کو نظر آ رہا ہے۔", en: "Your review was approved and is now visible to everyone." },
  rejected: { title: "About your review", ur: "آپ کا تبصرہ شائع نہیں کیا جا سکا۔ آپ اسے ایڈٹ کر کے دوبارہ بھیج سکتے ہیں۔", en: "Your review couldn't be published. You can edit it and send it again." },
  reply: { title: "The team replied to your review", ur: "ہماری ٹیم نے آپ کے تبصرے کا جواب دیا ہے۔", en: "Our team replied to your review." },
};
async function tellCustomer(review, kind, extra = {}) {
  try {
    const { createNotification } = require("../notificationController");
    const m = MSG[kind];
    await createNotification({ userId: review.userId, title: m.title, message: `${m.ur}\n${m.en}`, link: "/reviews", emailCopy: false });
    const { sendToUser } = require("../../email-sender/mailer");
    const key = { approved: "reviewApproved", rejected: "reviewRejected", reply: "reviewReply" }[kind];
    await sendToUser(review.userId, key, { rating: review.rating, comment: review.comment, ...extra });
  } catch (err) {
    console.error("[reviews] customer notice failed:", err && err.message);
  }
}

const statusOf = (r) => r.moderationStatus || "approved";
const shape = (r) => ({ ...r, status: statusOf(r), hasReply: !!(r.adminReply && r.adminReply.text) });

// GET /admin/reviews?status=all|pending|published|hidden|rejected&rating=&replied=1&q=&sort=newest|oldest|rating_high|rating_low&page=&limit=
exports.listReviews = async (req, res) => {
  try {
    const { status = "all", rating, replied, q, sort = "newest" } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const filter = {};
    if (status === "pending") filter.moderationStatus = "pending";
    else if (status === "rejected") filter.moderationStatus = "rejected";
    else if (status === "published") filter.isPublished = true;
    else if (status === "hidden") { filter.isPublished = false; filter.moderationStatus = { $nin: ["pending", "rejected"] }; }
    if (rating && Number(rating) >= 1 && Number(rating) <= 5) filter.rating = Number(rating);
    if (replied === "1" || replied === "true") filter["adminReply.text"] = { $nin: ["", null] };
    if (replied === "0" || replied === "false") filter.$or = [{ "adminReply.text": "" }, { "adminReply.text": null }, { "adminReply.text": { $exists: false } }];
    const search = stripTags(q).slice(0, 80);
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      const searchOr = [{ name: rx }, { comment: rx }, { city: rx }];
      if (filter.$or) { filter.$and = [{ $or: filter.$or }, { $or: searchOr }]; delete filter.$or; } else filter.$or = searchOr;
    }
    const sortBy = { newest: { createdAt: -1, _id: -1 }, oldest: { createdAt: 1, _id: 1 }, rating_high: { rating: -1, createdAt: -1 }, rating_low: { rating: 1, createdAt: -1 } }[sort] || { createdAt: -1, _id: -1 };

    const [reviews, total, agg] = await Promise.all([
      Review.find(filter).sort(sortBy).skip((page - 1) * limit).limit(limit).lean(),
      Review.countDocuments(filter),
      Review.aggregate([{ $group: {
        _id: null,
        avg: { $avg: "$rating" }, n: { $sum: 1 },
        pending: { $sum: { $cond: [{ $eq: ["$moderationStatus", "pending"] }, 1, 0] } },
        rejected: { $sum: { $cond: [{ $eq: ["$moderationStatus", "rejected"] }, 1, 0] } },
        hidden: { $sum: { $cond: [{ $and: [{ $eq: ["$isPublished", false] }, { $not: [{ $in: ["$moderationStatus", ["pending", "rejected"]] }] }] }, 1, 0] } },
        replied: { $sum: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ["$adminReply.text", ""] } }, 0] }, 1, 0] } },
        s1: { $sum: { $cond: [{ $eq: ["$rating", 1] }, 1, 0] } }, s2: { $sum: { $cond: [{ $eq: ["$rating", 2] }, 1, 0] } },
        s3: { $sum: { $cond: [{ $eq: ["$rating", 3] }, 1, 0] } }, s4: { $sum: { $cond: [{ $eq: ["$rating", 4] }, 1, 0] } },
        s5: { $sum: { $cond: [{ $eq: ["$rating", 5] }, 1, 0] } },
      } }]),
    ]);
    const a = agg[0] || {};
    res.status(200).json({
      success: true,
      reviews: reviews.map(shape),
      summary: {
        total: a.n || 0, average: a.n ? Math.round(a.avg * 10) / 10 : null,
        hidden: a.hidden || 0, pending: a.pending || 0, rejected: a.rejected || 0, replied: a.replied || 0,
        distribution: { 1: a.s1 || 0, 2: a.s2 || 0, 3: a.s3 || 0, 4: a.s4 || 0, 5: a.s5 || 0 },
      },
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit) || 1, total },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

async function load(req, res) {
  if (!isId(req.params.id)) { fail(res, 400, "Invalid id."); return null; }
  const r = await Review.findById(req.params.id);
  if (!r) { fail(res, 404, "Review not found."); return null; }
  return r;
}

// Core state changes shared by single + bulk endpoints (no response handling).
async function approveOne(r, admin) {
  r.moderationStatus = "approved"; r.isPublished = true; r.rejectionReason = "";
  r.moderatedBy = admin.name; r.moderatedAt = new Date();
  await r.save();
}
async function rejectOne(r, admin, reason) {
  r.moderationStatus = "rejected"; r.isPublished = false; r.rejectionReason = reason || "";
  r.moderatedBy = admin.name; r.moderatedAt = new Date();
  await r.save();
}

// PATCH /admin/reviews/:id/publish { isPublished } — kept for compatibility (Hide / Publish).
exports.setReviewPublished = async (req, res) => {
  try {
    const r = await load(req, res); if (!r) return;
    const isPublished = !!req.body.isPublished;
    r.isPublished = isPublished;
    if (isPublished && r.moderationStatus !== "approved") { r.moderationStatus = "approved"; r.rejectionReason = ""; r.moderatedBy = req.admin.name; r.moderatedAt = new Date(); }
    await r.save();
    await audit(req, `${isPublished ? "Published" : "Hid"} a review by ${r.name}`);
    res.status(200).json({ success: true, review: shape(r.toObject()) });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// POST /admin/reviews/:id/approve
exports.approve = async (req, res) => {
  try {
    const r = await load(req, res); if (!r) return;
    await approveOne(r, req.admin);
    await audit(req, `Approved a review by ${r.name}`);
    tellCustomer(r, "approved");
    res.status(200).json({ success: true, review: shape(r.toObject()) });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// POST /admin/reviews/:id/reject { reason }
exports.reject = async (req, res) => {
  try {
    const r = await load(req, res); if (!r) return;
    const reason = stripTags(req.body.reason).slice(0, 300);
    await rejectOne(r, req.admin, reason);
    await audit(req, `Rejected a review by ${r.name}${reason ? ` (${reason})` : ""}`);
    tellCustomer(r, "rejected", { reason });
    res.status(200).json({ success: true, review: shape(r.toObject()) });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// PATCH /admin/reviews/:id { comment?, city?, name?, role? } — fix wording / remove personal details.
// The star rating is deliberately NOT editable: changing a customer's score would falsify the average.
exports.edit = async (req, res) => {
  try {
    const r = await load(req, res); if (!r) return;
    const b = req.body || {};
    let changed = false;
    if (b.comment !== undefined) {
      const comment = stripTags(b.comment);
      if (!comment) return fail(res, 400, "The review text can't be empty.");
      if (comment.length > 500) return fail(res, 400, "The review text must be 500 characters or fewer.");
      if (comment !== r.comment) {
        if (!r.editedByAdmin) r.originalComment = r.comment; // keep the customer's own words
        r.comment = comment; r.editedByAdmin = true; changed = true;
      }
    }
    if (b.city !== undefined) { r.city = stripTags(b.city).slice(0, 80); changed = true; }
    if (b.name !== undefined) {
      const name = stripTags(b.name).slice(0, 80);
      if (!name) return fail(res, 400, "The display name can't be empty.");
      r.name = name; changed = true;
    }
    if (b.role !== undefined && ["donor", "seeker", "hospital"].includes(b.role)) { r.role = b.role; changed = true; }
    if (!changed) return fail(res, 400, "Nothing to update.");
    await r.save();
    await audit(req, `Edited a review by ${r.name}`);
    res.status(200).json({ success: true, review: shape(r.toObject()) });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// POST /admin/reviews/:id/reply { text }  — public reply shown under the review in the app.
exports.reply = async (req, res) => {
  try {
    const r = await load(req, res); if (!r) return;
    const text = stripTags(req.body.text);
    if (!text) return fail(res, 400, "Write a reply first.");
    if (text.length > 600) return fail(res, 400, "Replies can be up to 600 characters.");
    const isNew = !(r.adminReply && r.adminReply.text);
    r.adminReply = { text, byName: req.admin.name, repliedAt: new Date() };
    await r.save();
    await audit(req, `${isNew ? "Replied to" : "Updated the reply to"} a review by ${r.name}`);
    tellCustomer(r, "reply", { reply: text, agent: req.admin.name });
    res.status(200).json({ success: true, review: shape(r.toObject()) });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// DELETE /admin/reviews/:id/reply
exports.deleteReply = async (req, res) => {
  try {
    const r = await load(req, res); if (!r) return;
    r.adminReply = { text: "", byName: "", repliedAt: null };
    await r.save();
    await audit(req, `Removed the reply to a review by ${r.name}`);
    res.status(200).json({ success: true, review: shape(r.toObject()) });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// DELETE /admin/reviews/:id
exports.deleteReview = async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, 400, "Invalid id.");
    const review = await Review.findByIdAndDelete(req.params.id);
    if (!review) return fail(res, 404, "Review not found.");
    await audit(req, `Deleted a review by ${review.name}`);
    res.status(200).json({ success: true });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// POST /admin/reviews/bulk { ids, action: approve|reject|hide|publish|delete, reason? }
exports.bulk = async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];
    const action = String(req.body.action || "");
    if (!ids.length || ids.length > 100 || !ids.every(isId)) return fail(res, 400, "Select between 1 and 100 reviews.");
    if (!["approve", "reject", "hide", "publish", "delete"].includes(action)) return fail(res, 400, "Unknown bulk action.");
    const reason = stripTags(req.body.reason).slice(0, 300);
    const docs = await Review.find({ _id: { $in: ids } });
    let affected = 0;
    for (const r of docs) {
      if (action === "approve") { await approveOne(r, req.admin); tellCustomer(r, "approved"); }
      else if (action === "reject") { await rejectOne(r, req.admin, reason); tellCustomer(r, "rejected", { reason }); }
      else if (action === "hide") { r.isPublished = false; await r.save(); }
      else if (action === "publish") { r.isPublished = true; if (r.moderationStatus !== "approved") { r.moderationStatus = "approved"; r.rejectionReason = ""; } await r.save(); }
      else if (action === "delete") { await Review.deleteOne({ _id: r._id }); }
      affected += 1;
    }
    await audit(req, `Bulk ${action} on ${affected} review(s)`);
    res.status(200).json({ success: true, affected });
  } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

exports._internals = { stripTags, statusOf, shape };
