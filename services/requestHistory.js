// Request history is never deleted by users (owner decision D-3, 20 Dec 2026;
// Request Lifecycle FD §16). What used to be "delete" is now "Hide from My List":
//
//  - only a participant of the request can hide it, and only from their OWN list
//    (seeker -> seekerHiddenAt, donor -> donorDismissedAt);
//  - only finished requests can be hidden (an active request must stay visible);
//  - the database record, the other participant's copy, Admin views and the audit
//    trail are untouched; each hide is recorded as an append-only RequestEvent;
//  - a request the caller is not part of answers NOT_FOUND, so nobody can learn
//    whether someone else's request exists, let alone change it.
//
// Pure dependency injection (models passed in) so it is unit-testable without a DB.

const { TERMINAL_STATUSES } = require("./donationLifecycle/constants");

const OBJECT_ID = /^[a-f0-9]{24}$/i;
const ok = (data = {}) => ({ ok: true, ...data });
const fail = (status, code) => ({ ok: false, status, code });

function createRequestHistory({ DonationRequest, Donor, RequestEvent, now = () => new Date() }) {
  const donorIdOfUser = async (userId) => {
    const d = await Donor.findOne({ userId }).select("_id").lean();
    return d ? String(d._id) : null;
  };

  const record = async (event) => {
    try {
      await RequestEvent.create(event);
    } catch (err) {
      // Audit failures never undo the user's action, but they must be visible.
      console.error("[requestHistory] audit event failed:", err.message);
    }
  };

  /**
   * Hide one finished request from the caller's own list.
   * @param {{ requestId: string, userId: string, as?: "seeker"|"donor" }} args
   *   `as` picks the side when the caller is both seeker and donor of the request.
   */
  async function hideForUser({ requestId, userId, as }) {
    if (!OBJECT_ID.test(String(requestId || ""))) return fail(404, "NOT_FOUND");
    const uid = String(userId || "");
    if (!uid) return fail(404, "NOT_FOUND");

    const r = await DonationRequest.findById(requestId)
      .select("_id seekerId donorId status seekerHiddenAt donorDismissedAt")
      .lean();
    if (!r) return fail(404, "NOT_FOUND");

    const isSeeker = String(r.seekerId) === uid;
    const myDonorId = await donorIdOfUser(uid);
    const isDonor = !!myDonorId && String(r.donorId) === myDonorId;
    if (!isSeeker && !isDonor) return fail(404, "NOT_FOUND");

    const side = isSeeker && isDonor ? (as === "donor" ? "donor" : "seeker") : isSeeker ? "seeker" : "donor";
    if (!TERMINAL_STATUSES.includes(r.status)) return fail(409, "REQUEST_STILL_ACTIVE");

    const field = side === "seeker" ? "seekerHiddenAt" : "donorDismissedAt";
    if (r[field]) return ok({ requestId: String(r._id), side, alreadyHidden: true });

    const at = now();
    const owner = side === "seeker" ? { seekerId: r.seekerId } : { donorId: r.donorId };
    const res = await DonationRequest.updateOne(
      { _id: r._id, ...owner, status: { $in: [...TERMINAL_STATUSES] }, [field]: null },
      { $set: { [field]: at } },
    );
    if (!res || res.modifiedCount !== 1) {
      // Lost a race with ourselves (double tap): already hidden is a success.
      return ok({ requestId: String(r._id), side, alreadyHidden: true });
    }
    await record({
      requestId: r._id,
      type: "hidden_from_list",
      actorUserId: uid,
      actorRole: side,
      at,
      data: { status: r.status },
      eventKey: `hide:${String(r._id)}:${side}`,
    });
    return ok({ requestId: String(r._id), side, alreadyHidden: false });
  }

  /**
   * Hide every finished request of this seeker with the given status (the old
   * "clear history" / "delete rejected" calls).
   */
  async function hideAllForSeeker({ seekerId, status }) {
    if (!TERMINAL_STATUSES.includes(status)) return fail(400, "ONLY_FINISHED");
    const rows = await DonationRequest.find({ seekerId, status, seekerHiddenAt: null }).select("_id status").lean();
    let hidden = 0;
    for (const row of rows) {
      const result = await hideForUser({ requestId: String(row._id), userId: String(seekerId), as: "seeker" });
      if (result.ok && !result.alreadyHidden) hidden += 1;
    }
    return ok({ hidden });
  }

  return { hideForUser, hideAllForSeeker };
}

let instance = null;
const get = () => {
  if (!instance) {
    const { DonationRequest, Donor } = require("../models/formModel");
    const RequestEvent = require("../models/requestEventModel");
    instance = createRequestHistory({ DonationRequest, Donor, RequestEvent });
  }
  return instance;
};

module.exports = {
  createRequestHistory,
  hideForUser: (args) => get().hideForUser(args),
  hideAllForSeeker: (args) => get().hideAllForSeeker(args),
};
