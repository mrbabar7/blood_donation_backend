const mongoose = require("mongoose");
const { DonationRequest } = require("../../models/formModel");
const lifecycle = require("../../services/donationLifecycle");
const { seekerViewOfRequest } = require("../../services/requestPrivacy");
const { ACTIVE_STATUSES, STATUS } = require("../../services/donationLifecycle/constants");
const { parseLimit, olderThanFilter } = require("../../utils/chatPagination");
const {
  REQUEST_PAGE,
  SEEKER_TABS,
  decodeRankedCursor,
  fetchRankedPage,
} = require("../../utils/requestPagination");

// The donor of each request, with the canonical profile photo (linked User).
const DONOR_POPULATE = {
  path: "donorId",
  select:
    "fullName bloodType district province mobileNumber profilePicture rating totalRatings livesSaved",
  populate: {
    path: "userId",
    select: "isOnline lastSeen profilePicture",
  },
};

// Surface the donor's canonical photo (linked User) on the donor object.
// The donor's phone number stays hidden until Arrangement Confirmed
// (seekerViewOfRequest, services/requestPrivacy.js).
const shapeRequest = (r) => {
  const obj = seekerViewOfRequest(r);
  if (obj.donorId && typeof obj.donorId === "object") {
    obj.donorId.profilePicture =
      obj.donorId.userId?.profilePicture || obj.donorId.profilePicture || "";
  }
  return obj;
};

// GET /seeker/my-requests?tab=active|history&limit=10[&cursor=...]
// One server-side page of ONE tab. Active lists in-progress requests (accepted family) before
// waiting (pending) ones; History lists everything closed. The first page (no cursor) also
// carries the tab totals, the donors that already have an open request (the app uses them for
// "Re-notify") and the server-computed lifecycle flags - later pages skip that work.
const getMyRequestsPage = async (req, res, seekerId, limit) => {
  const tab = SEEKER_TABS[String(req.query.tab || "")];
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
  // Enforce the 12-hour deadline before listing (same guarantee as the unpaginated path).
  if (first) await lifecycle.expireDue({ seekerId });

  const page = await fetchRankedPage({
    ranks: tab.ranks,
    cursor,
    limit,
    findRows: ({ rankFilter, before, limit: n }) => {
      const filter = { seekerId, seekerHiddenAt: null, ...rankFilter };
      if (before) {
        filter.$and = [olderThanFilter(before, (id) => new mongoose.Types.ObjectId(id))];
      }
      return DonationRequest.find(filter)
        .populate(DONOR_POPULATE)
        .sort({ createdAt: -1, _id: -1 })
        .limit(n);
    },
  });

  const body = {
    success: true,
    requests: page.items.map(shapeRequest),
    pagination: { limit, hasMore: page.hasMore, nextCursor: page.nextCursor },
    serverTime: new Date().toISOString(),
  };

  if (first) {
    const [renotify, blockedBy, active, history, openDonors] = await Promise.all([
      lifecycle.renotifyInfo({ seekerId }),
      lifecycle.seekerCompletionBlock(seekerId),
      DonationRequest.countDocuments({ seekerId, seekerHiddenAt: null, ...SEEKER_TABS.active.count }),
      DonationRequest.countDocuments({ seekerId, seekerHiddenAt: null, ...SEEKER_TABS.history.count }),
      DonationRequest.distinct("donorId", { seekerId, status: { $in: [...ACTIVE_STATUSES] } }),
    ]);
    body.counts = { active, history };
    body.openDonorIds = openDonors.map(String);
    body.renotifyReleased = { count: renotify.count, visible: renotify.visible };
    body.sendBlocked = Boolean(blockedBy);
  }
  return res.status(200).json(body);
};

// GET /seeker/my-requests/counts -> { active, completed }: the two numbers the tab badge, the
// side drawer and the Home stats strip show, without downloading the request list.
exports.getMyRequestCounts = async (req, res) => {
  try {
    const seekerId = req.user.id || req.user._id;
    await lifecycle.expireDue({ seekerId });
    const [active, completed] = await Promise.all([
      DonationRequest.countDocuments({ seekerId, status: { $in: [...ACTIVE_STATUSES] } }),
      DonationRequest.countDocuments({ seekerId, status: STATUS.COMPLETED }),
    ]);
    res.status(200).json({ success: true, active, completed });
  } catch (error) {
    console.error("Get My Request Counts Error:", error);
    res.status(500).json({ success: false, message: "Failed to fetch request counts" });
  }
};

exports.getMyRequests = async (req, res) => {
  try {
    const seekerId = req.user.id || req.user._id;

    // Paginated mode is selected by `?tab=` (the Requests screen). Without it the original
    // everything-in-one-response behaviour below is unchanged for every other caller.
    if (req.query.tab !== undefined && req.query.tab !== "") {
      const pageLimit = parseLimit(req.query.limit, REQUEST_PAGE) ?? REQUEST_PAGE.fallback;
      return await getMyRequestsPage(req, res, seekerId, pageLimit);
    }

    // Enforce the 12-hour deadline for this seeker before listing (the background worker
    // does the same for everyone; this just guarantees a fresh answer if it lags).
    await lifecycle.expireDue({ seekerId });

    // Requests the seeker hid from their own list ("Hide from My List") are left out;
    // they are only ever finished requests, so no active state is affected.
    const requests = await DonationRequest.find({ seekerId, seekerHiddenAt: null })
      .populate(DONOR_POPULATE)
      .sort({ createdAt: -1 });

    const shaped = requests.map(shapeRequest);

    // Server-computed lifecycle flags so the app never derives them itself.
    const [renotify, blockedBy] = await Promise.all([
      lifecycle.renotifyInfo({ seekerId }),
      lifecycle.seekerCompletionBlock(seekerId),
    ]);

    res.status(200).json({
      success: true,
      count: shaped.length,
      requests: shaped,
      serverTime: new Date().toISOString(),
      renotifyReleased: { count: renotify.count, visible: renotify.visible },
      sendBlocked: Boolean(blockedBy),
    });
  } catch (error) {
    console.error("Get My Requests Error:", error);
    res
      .status(500)
      .json({
        success: false,
        message: "Failed to fetch requests",
        error: error.message,
      });
  }
};
