// Requests made before the new Request Lifecycle. They are history now: nobody can
// act on them, nothing changes them and nothing deletes them. This module is the only
// place that still knows their old statuses. It
//  - shows them in History and on the request screen as read-only cards;
//  - says whose chat can still be opened (reading only);
//  - gives queries and Admin pages one way to read "completed" and "the status" of a
//    request, whichever kind it is.
//
// Old statuses with one clear equivalent in the approved list (FD 4.2) are shown with
// it. Every other old request, unfinished ones included, is shown as "Closed" instead
// of guessing an outcome that never happened.
const { areaOf } = require("./view");
const { ENGINE_V2, FINAL, fixture } = require("./statuses");

const CLOSED = "earlier_closed";
const CLOSED_NAME = "Closed";

const FINAL_OF = Object.freeze({
  completed: FINAL.COMPLETED_SEEKER_CONFIRMED,
  rejected: FINAL.REJECTED,
  expired: FINAL.EXPIRED,
  auto_released: FINAL.DONOR_DONATED_ELSEWHERE,
  cancelled_by_seeker: FINAL.CANCELLED_BY_SEEKER,
});

// The donor had accepted, so a conversation can exist.
const CHAT_READABLE = Object.freeze([
  "accepted", "locked", "on_hold", "donation_started", "seeker_not_yet", "donation_agreed",
  "completed", "released", "auto_released", "donor_unable", "reported",
]);

const NAMES = Object.fromEntries([...fixture.stages, ...fixture.finals].map((x) => [x.key, x.name]));
const COMPLETED_FINALS = [FINAL.COMPLETED_SEEKER_CONFIRMED, FINAL.COMPLETED_ADMIN_VERIFIED];

const isEarlier = (request) => !!request && request.engine !== ENGINE_V2;
const iso = (d) => (d ? new Date(d).toISOString() : null);

/** The key a request is shown with: its stage or final status, for either kind. */
function statusKeyOf(request) {
  if (isEarlier(request)) return FINAL_OF[request.status] || CLOSED;
  const lc = request.lc || {};
  return (lc.final && lc.final.status) || lc.stage || null;
}
const statusNameOf = (request) => {
  const key = statusKeyOf(request);
  return key === CLOSED ? CLOSED_NAME : NAMES[key] || key;
};

/** When an old request ended, from the time its own flow recorded. */
function endedAt(r) {
  const own = {
    completed: r.completedAt,
    expired: r.expiredAt || r.expiresAt,
    released: r.releasedAt,
    auto_released: r.releasedAt,
    donor_unable: r.donorUnableAt,
    reported: r.reportedAt,
    cancelled_by_seeker: r.cancelledAt,
  }[r.status];
  return own || r.updatedAt || r.createdAt || null;
}

/** Same shape as cardView (view.js), with nothing to act on and no contact details. */
function earlierCardView(request, role, { donor = null } = {}) {
  const loc = request.seekerLocation || {};
  const seekerSees = role === "seeker";
  return {
    id: String(request._id),
    engine: ENGINE_V2,
    earlier: true,
    kind: "card",
    role,
    method: null,
    requestId: null,
    unitId: null,
    bloodGroup: request.requestedBloodType || "",
    stage: null,
    label: null,
    holdReasons: [],
    final: { status: statusKeyOf(request), at: iso(endedAt(request)), by: null },
    deadline: null,
    paused: null,
    validity: null,
    appointment: null,
    allowedActions: [],
    chatState: CHAT_READABLE.includes(request.status) ? "read_only" : "none",
    version: 0,
    t3ExtensionsLeft: 0,
    needsAttentionAt: null,
    failure: null,
    checkIn: null,
    createdAt: iso(request.requestedAt || request.createdAt),
    acceptedAt: null,
    contactShared: false,
    canReportProblem: false,
    notes: "",
    requestEdit: null,
    case: null,
    requestAgainAt: null,
    availableAgainAt: null,
    rating: null,
    campaign: null,
    seeker: { id: String(request.seekerId), name: request.seekerName || "", phone: seekerSees ? request.seekerPhone || "" : "" },
    location: { province: loc.province || "", city: loc.city || "", addressLine: seekerSees ? loc.addressLine || "" : "" },
    donor: donor
      ? { id: String(donor._id), name: donor.fullName || "", bloodType: donor.bloodType || "", area: areaOf(donor), phone: seekerSees ? "" : donor.mobileNumber || "" }
      : { id: String(request.donorId) },
  };
}

// ---- queries over both kinds of request
/** Completed donations, optionally since a date. */
const completedFilter = (since = null) => ({
  $or: [
    { status: "completed", ...(since ? { completedAt: { $gte: since } } : {}) },
    { engine: ENGINE_V2, "lc.final.status": { $in: COMPLETED_FINALS }, ...(since ? { "lc.final.at": { $gte: since } } : {}) },
  ],
});
/** Aggregation expression: when a completed request was completed. */
const COMPLETED_AT = { $ifNull: ["$lc.final.at", "$completedAt"] };
/** Aggregation expression: one status value per request, for grouping. */
const STATUS_KEY = {
  $cond: [
    { $eq: ["$engine", ENGINE_V2] },
    { $ifNull: ["$lc.final.status", "$lc.stage"] },
    {
      $switch: {
        branches: Object.entries(FINAL_OF).map(([from, to]) => ({ case: { $eq: ["$status", from] }, then: to })),
        default: CLOSED,
      },
    },
  ],
};

/**
 * Startup: request history is never deleted automatically (owner decision D-3). Some
 * databases still hold the old index that removes a request at its `expireAt` date, so
 * the date is cleared from every request that has one. Nothing else is touched.
 */
async function keepForever(DonationRequest = require("../../models/formModel").DonationRequest) {
  const r = await DonationRequest.updateMany({ expireAt: { $ne: null } }, { $set: { expireAt: null } });
  return r.modifiedCount || 0;
}

module.exports = {
  CLOSED, CLOSED_NAME, FINAL_OF, CHAT_READABLE, COMPLETED_FINALS, COMPLETED_AT, STATUS_KEY,
  isEarlier, statusKeyOf, statusNameOf, endedAt, earlierCardView, completedFilter, keepForever,
};
