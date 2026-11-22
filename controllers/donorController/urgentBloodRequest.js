const { Donor, DonationRequest } = require("../../models/formModel");
const mongoose = require("mongoose");
const lifecycle = require("../../services/donationLifecycle");
const { parseLimit, olderThanFilter } = require("../../utils/chatPagination");
const {
  REQUEST_PAGE,
  DONOR_TABS,
  decodeRankedCursor,
  fetchRankedPage,
} = require("../../utils/requestPagination");

// One request as the donor's app renders it: the seeker's details flattened onto `seekerId`.
const formatRequest = (reqItem) => {
  const itemObj = reqItem.toObject();

  return {
    ...itemObj,
    seekerId: {
      _id: itemObj.seekerId?._id,
      fullName: itemObj.seekerName || "Blood Seeker",
      phone: itemObj.seekerPhone || "",
      email: itemObj.seekerId?.email || "",
      profilePicture: itemObj.seekerId?.profilePicture || "",
      location: itemObj.seekerLocation
        ? `${itemObj.seekerLocation.addressLine}, ${itemObj.seekerLocation.city}, ${itemObj.seekerLocation.province}`
        : "Location details unavailable",
      city: itemObj.seekerLocation?.city || "",
      province: itemObj.seekerLocation?.province || "",
      addressLine: itemObj.seekerLocation?.addressLine || "",
    },
  };
};

// GET /donors/my-requests?tab=waiting|accepted|history&limit=10[&cursor=...]
// One server-side page of ONE tab (cards this donor dismissed stay hidden, as before). The first
// page (no cursor) also returns the three tab totals.
const sendPage = async (req, res, donor, limit) => {
  const tab = DONOR_TABS[String(req.query.tab || "")];
  if (!tab) {
    return res.status(400).json({ success: false, message: "Invalid tab." });
  }
  let cursor = null;
  if (req.query.cursor !== undefined && req.query.cursor !== "") {
    cursor = decodeRankedCursor(String(req.query.cursor));
    if (!cursor) {
      return res.status(400).json({ success: false, message: "Invalid pagination cursor." });
    }
  }
  const first = !cursor;
  // An expired request must leave Waiting immediately even if the worker has not swept it yet.
  if (first) await lifecycle.expireDue({ donorId: donor._id });

  const base = { donorId: donor._id, donorDismissedAt: null };
  const page = await fetchRankedPage({
    ranks: tab.ranks,
    cursor,
    limit,
    findRows: ({ rankFilter, before, limit: n }) => {
      const filter = { ...base, ...rankFilter };
      if (before) {
        filter.$and = [olderThanFilter(before, (id) => new mongoose.Types.ObjectId(id))];
      }
      return DonationRequest.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(n)
        .populate("seekerId", "email profilePicture");
    },
  });

  const body = {
    success: true,
    serverTime: new Date().toISOString(),
    requests: page.items.map(formatRequest),
    pagination: { limit, hasMore: page.hasMore, nextCursor: page.nextCursor },
  };
  if (first) {
    const [waiting, accepted, history] = await Promise.all([
      DonationRequest.countDocuments({ ...base, ...DONOR_TABS.waiting.count }),
      DonationRequest.countDocuments({ ...base, ...DONOR_TABS.accepted.count }),
      DonationRequest.countDocuments({ ...base, ...DONOR_TABS.history.count }),
    ]);
    body.counts = { waiting, accepted, history };
  }
  return res.status(200).json(body);
};

exports.urgentBloodRequest = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;

    // 1. Verify current user's donor profile
    const donor = await Donor.findOne({ userId });
    if (!donor) {
      return res
        .status(404)
        .json({ success: false, message: "Donor profile not found" });
    }

    // Paginated mode is selected by `?tab=` (the Requests screen), NOT by `limit`: other callers
    // already send `status` + `limit` (e.g. the dashboard's "latest 2 completed") and must keep
    // the original response below (up to 300 rows, filtered by `status`).
    if (req.query.tab !== undefined && req.query.tab !== "") {
      const pageLimit = parseLimit(req.query.limit, REQUEST_PAGE) ?? REQUEST_PAGE.fallback;
      return await sendPage(req, res, donor, pageLimit);
    }

    // Enforce the 12-hour deadline for this donor first: an expired request must leave the
    // active (Waiting) list immediately even if the worker has not swept it yet.
    await lifecycle.expireDue({ donorId: donor._id });

    // 2. Dynamic filtering based on query params
    // donorDismissedAt: expired cards this donor cleared ("Dismiss") stay hidden for them
    // only - the request itself is never deleted (the seeker's history is untouched).
    const query = { donorId: donor._id, donorDismissedAt: null };
    if (req.query.status && req.query.status !== "ALL") {
      query.status = req.query.status;
    }

    // 3. Fetch requests and populate seeker info
    const requests = await DonationRequest.find(query)
      .sort({ createdAt: -1 })
      .limit(300) // newest first; keeps a busy donor's list load bounded
      .populate("seekerId", "email profilePicture");

    // 4. Format requests with seeker details
    const formattedRequests = requests.map(formatRequest);

    res
      .status(200)
      .json({
        success: true,
        // Server clock, so the app can run the nudge-cooldown countdown against the server's
        // time instead of a possibly wrong device clock.
        serverTime: new Date().toISOString(),
        count: formattedRequests.length,
        requests: formattedRequests,
      });
  } catch (error) {
    console.error("Donor Request Error:", error);
    res
      .status(500)
      .json({
        success: false,
        message: "Error fetching requests",
        error: error.message,
      });
  }
};
