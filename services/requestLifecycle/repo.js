// MongoDB access for the new Request Lifecycle (engine "v2"). The service only
// talks to the database through these functions, so its rules are tested with an
// in-memory repository of the same shape (tests/lifecycleV2*.test.js).
//
// Every card write is a compare-and-set on `lc.version` (no multi-document
// transactions needed). Every query on DonationRequest names `engine: "v2"` or
// a legacy `status`, so the legacy-guard hook in models/formModel.js is explicit.
const { DonationRequest, Donor } = require("../../models/formModel");
const BloodRequest = require("../../models/bloodRequestModel");
const RequestUnit = require("../../models/requestUnitModel");
const RequestEvent = require("../../models/requestEventModel");
const Address = require("../../models/addressModel");
const DonationLog = require("../../models/donationLogModel");
const { isBlockedBetween } = require("../../utils/blocks");
const legacy = require("../donationLifecycle");
const { ENGINE_V2, LEGACY_STATUS_FOR_V2, FINAL } = require("./statuses");

const V2 = { engine: ENGINE_V2 };

function createMongoRepo() {
  return {
    // ---- people
    getDonor: (donorId) => Donor.findById(donorId).lean(),
    getDonorByUserId: (userId) => Donor.findOne({ userId }).lean(),
    isBlockedBetween,
    seekerCompletionBlock: (seekerUserId, now) => legacy.seekerCompletionBlock(seekerUserId, now),
    getAddress: (addressId, userId) => Address.findOne({ _id: addressId, user: userId }).lean(),
    getPrimaryAddress: (userId) => Address.findOne({ user: userId, isPrimary: true }).lean(),

    // ---- requestability facts (TB-3)
    findOpenLegacyRequest: (seekerUserId, donorId) =>
      DonationRequest.findOne({ seekerId: seekerUserId, donorId, status: { $in: legacy.constants.ACTIVE_STATUSES } })
        .select("_id status")
        .lean(),
    findOpenV2Card: (seekerUserId, donorId) =>
      DonationRequest.findOne({ ...V2, seekerId: seekerUserId, donorId, "lc.final.status": null }).select("_id").lean(),
    lastRejectionAt: async (seekerUserId, donorId, since) => {
      const r = await DonationRequest.findOne({
        ...V2,
        seekerId: seekerUserId,
        donorId,
        "lc.final.status": FINAL.REJECTED,
        "lc.final.at": { $gt: since },
      })
        .sort({ "lc.final.at": -1 })
        .select("lc.final.at")
        .lean();
      return r ? r.lc.final.at : null;
    },

    // ---- request, unit, card
    createRequest: async (doc) => (await BloodRequest.create(doc)).toObject(),
    getRequest: (id) => BloodRequest.findById(id).lean(),
    /** Compare-and-set on the request's version. Returns the new document or null. */
    casRequest: (id, version, set) =>
      BloodRequest.findOneAndUpdate({ _id: id, version }, { $set: set, $inc: { version: 1 } }, { new: true }).lean(),
    createUnit: async (doc) => (await RequestUnit.create(doc)).toObject(),
    getUnit: (id) => RequestUnit.findById(id).lean(),
    addUnitAttempt: (unitId, cardId) => RequestUnit.updateOne({ _id: unitId }, { $addToSet: { attemptCardIds: cardId } }),

    /** Creates a card. Throws { code: 11000 } if the pair already has an open card. */
    createCard: async (doc) =>
      (
        await DonationRequest.create({
          ...doc,
          ...V2,
          status: LEGACY_STATUS_FOR_V2,
          v2OpenPair: `${doc.seekerId}:${doc.donorId}`,
        })
      ).toObject(),
    getCard: (id) => DonationRequest.findOne({ _id: id, ...V2 }).lean(),
    /**
     * Compare-and-set of a card's state: succeeds only if `lc.version` is still
     * `version`. Returns the updated card, or null when another change won.
     */
    casCard: (id, version, lc, extraSet = {}) => {
      const update = { $set: { lc, ...extraSet } };
      // A final card frees the seeker-donor pair (D-3).
      if (lc.final && lc.final.status) update.$unset = { v2OpenPair: 1 };
      return DonationRequest.findOneAndUpdate({ _id: id, ...V2, "lc.version": version }, update, { new: true }).lean();
    },
    /** Location edits reach every open card of the request (RL-77). */
    setOpenCardsLocation: (requestId, seekerLocation) =>
      DonationRequest.updateMany(
        { ...V2, "lc.parentRequestId": requestId, "lc.final.status": null },
        { $set: { seekerLocation } },
      ),
    listCardsOfRequest: (requestId) =>
      DonationRequest.find({ ...V2, "lc.parentRequestId": requestId }).sort({ createdAt: 1 }).lean(),

    /** Cards the worker must look at now (indexed on lc.nextDeadlineAt, engine v2 only). */
    listDueCards: (now, limit) =>
      DonationRequest.find({ ...V2, "lc.nextDeadlineAt": { $lte: now } })
        .sort({ "lc.nextDeadlineAt": 1 })
        .limit(limit)
        .select("_id")
        .lean(),
    listDueReminderCards: (now, limit) =>
      DonationRequest.find({ ...V2, "lc.nextReminderAt": { $lte: now } })
        .sort({ "lc.nextReminderAt": 1 })
        .limit(limit)
        .select("_id")
        .lean(),
    /** Records sent reminders without changing the card's version (a reminder never changes a state). */
    markReminders: async (cardId, version, sentKeys, at, nextAt) => {
      const set = { "lc.nextReminderAt": nextAt };
      for (const k of sentKeys) set[`lc.reminders.${k}`] = at;
      const r = await DonationRequest.updateOne({ _id: cardId, ...V2, "lc.version": version }, { $set: set });
      return r.modifiedCount === 1;
    },
    // ---- Requests screens and Home (Step 8). Newest first, capped: a user's own cards.
    listCardsOfSeeker: (seekerUserId, limit) =>
      DonationRequest.find({ ...V2, seekerId: seekerUserId }).sort({ createdAt: -1 }).limit(limit).lean(),
    listCardsOfDonor: (donorId, limit) => DonationRequest.find({ ...V2, donorId }).sort({ createdAt: -1 }).limit(limit).lean(),
    listOpenCardsOfSeeker: (seekerUserId) => DonationRequest.find({ ...V2, seekerId: seekerUserId, "lc.final.status": null }).lean(),
    listOpenCardsOfDonor: (donorId, exceptCardId) =>
      DonationRequest.find({ ...V2, donorId, "lc.final.status": null, _id: { $ne: exceptCardId } }).lean(),
    listOpenCardsOfUnit: (unitId, exceptCardId) =>
      DonationRequest.find({ ...V2, "lc.unitId": unitId, "lc.final.status": null, _id: { $ne: exceptCardId } }).lean(),

    // ---- Commitment Lock (FD 8, D-22) and Unit claim (one candidate per Unit past Choose)
    // Single-document compare-and-set, like the legacy activeDonationRequestId mutex.
    // The Lock is refused while the donor holds a commitment in EITHER engine (TB-3).
    claimLock: async (donorId, cardId) => {
      const r = await Donor.updateOne(
        { _id: donorId, commitmentCardId: null, activeDonationRequestId: null },
        { $set: { commitmentCardId: cardId } },
      );
      return r.modifiedCount === 1;
    },
    releaseLock: (donorId, cardId) =>
      Donor.updateOne({ _id: donorId, commitmentCardId: cardId }, { $set: { commitmentCardId: null } }),
    claimUnit: async (unitId, cardId) => {
      const r = await RequestUnit.updateOne(
        { _id: unitId, committedCardId: null, state: "open" },
        { $set: { committedCardId: cardId, state: "in_progress" }, $inc: { version: 1 } },
      );
      return r.modifiedCount === 1;
    },
    releaseUnit: (unitId, cardId) =>
      RequestUnit.updateOne(
        { _id: unitId, committedCardId: cardId, state: "in_progress" },
        { $set: { committedCardId: null, state: "open" }, $inc: { version: 1 } },
      ),
    fillUnit: (unitId, cardId, at) =>
      RequestUnit.updateOne(
        { _id: unitId, state: { $in: ["open", "in_progress"] } },
        { $set: { state: "filled", committedCardId: cardId, filledAt: at }, $inc: { version: 1 } },
      ),

    // ---- completion (Mark as Complete, D-24): 90 days Not Eligible from the donation.
    // The same fields the legacy completion writes, so discovery, the rest-window
    // job and the stats keep working for both engines.
    setDonorEligibility: (donorId, from, until) =>
      Donor.updateOne(
        { _id: donorId },
        {
          $set: { isAvailable: false, lastDonationDate: from, nextAvailableDate: until, availabilityReconciled: false },
          $inc: { livesSaved: 1 },
        },
      ),
    logDonation: (donorId, cardId, at) => DonationLog.create({ donorId, requestId: cardId, date: at }),

    // ---- history (append-only; eventKey makes a retry write nothing)
    appendEvent: async (ev) => {
      try {
        await RequestEvent.create(ev);
        return true;
      } catch (err) {
        if (err && err.code === 11000) return false;
        throw err;
      }
    },
  };
}

module.exports = { createMongoRepo };
