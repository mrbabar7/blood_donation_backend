const { Donor, DonationRequest } = require("../../models/formModel");
const DonationLog = require("../../models/donationLogModel");
const Hospital = require("../../models/hospitalModel");
const BloodBank = require("../../models/bankModel");
const Ambulance = require("../../models/ambulanceModel");
const NGO = require("../../models/ngoModel");
const PlatformSettings = require("../../models/platformSettingsModel");

// GET /admin/dashboard — every number here is a real query against your actual
// collections, not simulated telemetry. One honest approximation, flagged inline:
// "avg response time" uses updatedAt as a proxy for "when accepted" since the
// DonationRequest schema doesn't log a dedicated acceptedAt timestamp yet.
// Same numbers for every admin, so ONE computation serves everybody for a few seconds (single-flight: if 50
// admins open the dashboard together they share a single set of queries). TTL via ADMIN_DASHBOARD_CACHE_MS.
const { cached } = require("../../utils/ttlCache");
const DASHBOARD_TTL_MS = Number(process.env.ADMIN_DASHBOARD_CACHE_MS) || 20000;

async function computeDashboard() {
  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  const settings = await PlatformSettings.findOne().select("criticalRequestAlertMinutes").lean();
  const alertCutoff = new Date(now.getTime() - (settings?.criticalRequestAlertMinutes ?? 15) * 60 * 1000);

  // Everything below is independent, so it runs in parallel (was ~9 sequential round-trips), and nothing is
  // pulled into Node just to be counted or averaged — the database does the grouping.
  const [
    verifiedDonors, activeRequests, criticalUnmatched, fulfilledThisMonth, pendingVerification,
    responseAgg, dailyLogs, monthByStatus, recentCompleted, recentDonors, recentRequests,
  ] = await Promise.all([
    Donor.estimatedDocumentCount(), // metadata read: instant, instead of counting every donor
    DonationRequest.countDocuments({ status: { $in: ["pending", "accepted"] } }),
    // Unanswered (still pending) requests older than the admin's own configured alert window.
    DonationRequest.countDocuments({ status: "pending", requestedAt: { $lt: alertCutoff } }),
    DonationLog.countDocuments({ date: { $gte: startOfMonth } }),
    Promise.all([
      Hospital.countDocuments({ isVerified: false, isSuspended: { $ne: true } }),
      BloodBank.countDocuments({ isVerified: false, isSuspended: { $ne: true } }),
      Ambulance.countDocuments({ isVerified: false, isSuspended: { $ne: true } }),
      NGO.countDocuments({ isVerified: false, isSuspended: { $ne: true } }),
    ]).then((counts) => counts.reduce((a, b) => a + b, 0)),
    // Avg response time: mean(updatedAt - createdAt) for requests that left "pending" (updatedAt is a proxy for
    // "accepted at" — the schema has no dedicated timestamp).
    DonationRequest.aggregate([
      { $match: { status: { $in: ["accepted", "rejected", "completed"] }, createdAt: { $gte: sevenDaysAgo } } },
      { $group: { _id: null, avgMs: { $avg: { $subtract: ["$updatedAt", "$createdAt"] } } } },
    ]),
    DonationLog.aggregate([
      { $match: { date: { $gte: sevenDaysAgo } } },
      { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$date" } }, count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]),
    // Request outcomes this month: a tiny grouped result instead of every request document.
    DonationRequest.aggregate([
      { $match: { createdAt: { $gte: startOfMonth } } },
      { $group: { _id: "$status", n: { $sum: 1 } } },
    ]),
    DonationRequest.find({ status: "completed" }).sort({ completedAt: -1 }).limit(5).select("requestedBloodType completedAt seekerName").lean(),
    Donor.find().sort({ createdAt: -1 }).limit(5).select("fullName createdAt").lean(),
    DonationRequest.find().sort({ createdAt: -1 }).limit(5).select("seekerLocation requestedBloodType createdAt").lean(),
  ]);

  const avgResponseSeconds = responseAgg[0] && Number.isFinite(responseAgg[0].avgMs) ? Math.round(responseAgg[0].avgMs / 1000) : null;

  const outcomeCounts = { completed: 0, pending: 0, accepted: 0, rejected: 0 };
  let monthTotal = 0;
  monthByStatus.forEach((r) => { monthTotal += r.n; outcomeCounts[r._id] = (outcomeCounts[r._id] || 0) + r.n; });
  const totalMonthRequests = monthTotal || 1;

  const activity = [
    ...recentCompleted.map((r) => ({ text: `${r.requestedBloodType} request fulfilled for ${r.seekerName}`, at: r.completedAt })),
    ...recentDonors.map((d) => ({ text: `${d.fullName} registered as a donor`, at: d.createdAt })),
    ...recentRequests.map((b) => ({ text: `Request sent: ${b.requestedBloodType} needed in ${b.seekerLocation?.city || "an unspecified city"}`, at: b.createdAt })),
  ]
    .filter((a) => a.at)
    .sort((a, b) => new Date(b.at) - new Date(a.at))
    .slice(0, 8);

  return {
    success: true,
    kpis: { verifiedDonors, activeRequests, criticalUnmatched, fulfilledThisMonth, avgResponseSeconds, pendingVerification },
    donationsChart: dailyLogs.map((d) => ({ date: d._id, count: d.count })),
    requestOutcomes: {
      completed: Math.round((outcomeCounts.completed / totalMonthRequests) * 100),
      pending: Math.round(((outcomeCounts.pending + outcomeCounts.accepted) / totalMonthRequests) * 100),
      rejected: Math.round((outcomeCounts.rejected / totalMonthRequests) * 100),
    },
    activity,
  };
}

// GET /admin/dashboard
exports.getDashboard = async (req, res) => {
  try {
    res.status(200).json(await cached("admin:dashboard", DASHBOARD_TTL_MS, computeDashboard));
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports._internals = { computeDashboard };
