// MongoDB access for the new Request Lifecycle (engine "v2"). The service only
// talks to the database through these functions, so its rules are tested with an
// in-memory repository of the same shape (tests/lifecycleV2*.test.js).
//
// Every card write is a compare-and-set on `lc.version` (no multi-document
// transactions needed). Every query on DonationRequest names its `engine`.
const { DonationRequest, Donor } = require("../../models/formModel");
const BloodRequest = require("../../models/bloodRequestModel");
const RequestUnit = require("../../models/requestUnitModel");
const RequestEvent = require("../../models/requestEventModel");
const Address = require("../../models/addressModel");
const DonationLog = require("../../models/donationLogModel");
const AdminCase = require("../../models/adminCaseModel");
const { CaseEvidence, CaseEvidenceAccess } = require("../../models/caseEvidenceModel");
const UserRestriction = require("../../models/userRestrictionModel");
const SendLimit = require("../../models/sendLimitModel");
const User = require("../../models/userMode");
const Notification = require("../../models/notificationModel");
const { isBlockedBetween } = require("../../utils/blocks");
const { FINAL } = require("./statuses");
const { CARDS } = require("./queries");

const V2 = CARDS;

function createMongoRepo() {
  return {
    // ---- people
    getDonor: (donorId) => Donor.findById(donorId).lean(),
    getDonorByUserId: (userId) => Donor.findOne({ userId }).lean(),
    getUserLanguage: async (userId) => {
      const u = await User.findById(userId).select("language").lean();
      return u && u.language === "ur" ? "ur" : "en";
    },
    /** Removes the name of a closed account from the other parties' notifications. */
    forgetPartyName: async ({ seekerUserId, donorId }) => {
      // On a card, the seeker's notifications name the donor and the donor's name the seeker
      for (const [who, role] of [[seekerUserId && { seekerId: seekerUserId }, "donor"], [donorId && { donorId }, "seeker"]]) {
        if (!who) continue;
        const ids = (await DonationRequest.find({ ...V2, ...who }).select("_id").lean()).map((c) => String(c._id));
        if (ids.length) await Notification.updateMany({ "data.cardId": { $in: ids }, "data.role": role }, { $unset: { "data.party": 1 } });
      }
    },
    isBlockedBetween,
    getAddress: (addressId, userId) => Address.findOne({ _id: addressId, user: userId }).lean(),
    getPrimaryAddress: (userId) => Address.findOne({ user: userId, isPrimary: true }).lean(),

    // ---- requestability facts (TB-3)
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
    // ---- Streak (FD 11)
    listUnitsOfRequest: (requestId) => RequestUnit.find({ requestId }).sort({ index: 1 }).lean(),
    updateUnit: (unitId, set) => RequestUnit.updateOne({ _id: unitId }, { $set: set, $inc: { version: 1 } }),
    /** Campaigns the worker must look at now (partial index on campaign.nextAt). */
    listDueCampaigns: (now, limit) =>
      BloodRequest.find({ "campaign.nextAt": { $lte: now } }).sort({ "campaign.nextAt": 1 }).limit(limit).select("_id").lean(),
    /**
     * Donors who could be suggested for a campaign: same blood group, the seeker's
     * area first, with the discovery filters (FD 15). The requestability check then
     * decides donor by donor.
     */
    listCandidateDonors: async ({ seekerUserId, bloodGroup, city, province, limit, now }) => {
      const { exactAreaRegex } = require("../../utils/donorMatching");
      const base = {
        userId: { $ne: seekerUserId },
        bloodType: bloodGroup,
        isSuspended: { $ne: true },
        isBlacklisted: { $ne: true },
        appearsInPublicSearch: { $ne: false },
        visibilityScope: { $ne: "hidden" },
        donorType: { $ne: "COMPENSATION" },
        commitmentCardId: null,
        requestRestrictedUntil: { $not: { $gt: now } },
        nextAvailableDate: { $not: { $gt: now } },
        availabilitySwitch: { $ne: false },
      };
      const fields = "fullName bloodType district province city userId location showExactDistance visibilityScope";
      const local = city
        ? await Donor.find({ ...base, $or: [{ district: exactAreaRegex(city) }, { city: exactAreaRegex(city) }] }).select(fields).limit(limit).lean()
        : [];
      if (local.length >= limit) return local;
      const more = await Donor.find({ ...base, _id: { $nin: local.map((d) => d._id) }, ...(province ? { province: exactAreaRegex(province) } : {}) })
        .select(fields)
        .limit(limit - local.length)
        .lean();
      return [...local, ...more];
    },
    /** Open cards per donor by stage (Pending and Accepted, held ones included; D-25). */
    countOpenCardsOfDonors: async (donorIds) => {
      const rows = await DonationRequest.aggregate([
        { $match: { ...V2, donorId: { $in: donorIds }, "lc.final.status": null, "lc.stage": { $in: ["pending", "accepted"] } } },
        { $group: { _id: { donorId: "$donorId", stage: "$lc.stage" }, n: { $sum: 1 } } },
      ]);
      const out = new Map();
      for (const r of rows) {
        const k = String(r._id.donorId);
        const x = out.get(k) || { pending: 0, accepted: 0 };
        x[r._id.stage] = r.n;
        out.set(k, x);
      }
      return out;
    },

    /**
     * Creates a card. Throws { code: 11000 } if the pair already has an open card or,
     * with `oneCardPerUnit` (Streak and multi-unit Appointment), if the Unit has one;
     * the error then carries `unitTaken`.
     */
    createCard: async (doc, { oneCardPerUnit = false } = {}) => {
      try {
        const card = await DonationRequest.create({
          ...doc,
          ...V2,
          v2OpenPair: `${doc.seekerId}:${doc.donorId}`,
          ...(oneCardPerUnit ? { v2OpenUnit: String(doc.lc.unitId) } : {}),
        });
        return card.toObject();
      } catch (e) {
        if (e && e.code === 11000 && e.keyPattern && e.keyPattern.v2OpenUnit) e.unitTaken = true;
        throw e;
      }
    },
    getCard: (id) => DonationRequest.findOne({ _id: id, ...V2 }).lean(),
    /**
     * Compare-and-set of a card's state: succeeds only if `lc.version` is still
     * `version`. Returns the updated card, or null when another change won.
     */
    casCard: (id, version, lc, extraSet = {}) => {
      const update = { $set: { lc, ...extraSet } };
      // A final card frees the seeker-donor pair (D-3) and its Unit (OC-1).
      if (lc.final && lc.final.status) update.$unset = { v2OpenPair: 1, v2OpenUnit: 1 };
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
    // A Streak card is listed inside its campaign, never on its own (N-6).
    listCampaignsOfSeeker: (seekerUserId, limit) =>
      BloodRequest.find({ seekerId: seekerUserId, method: "streak", campaign: { $ne: null }, seekerHiddenAt: null }).sort({ createdAt: -1 }).limit(limit).lean(),
    listCardsOfSeeker: (seekerUserId, limit) =>
      DonationRequest.find({ ...V2, seekerId: seekerUserId, "lc.method": { $ne: "streak" }, seekerHiddenAt: null }).sort({ createdAt: -1 }).limit(limit).lean(),
    listCardsOfDonor: (donorId, limit) => DonationRequest.find({ ...V2, donorId, donorDismissedAt: null }).sort({ createdAt: -1 }).limit(limit).lean(),
    /** "Hide from My List" (D-3): one person's own list only. Never deletes anything. */
    hideCard: (id, role, at) =>
      DonationRequest.updateOne({ _id: id }, { $set: { [role === "seeker" ? "seekerHiddenAt" : "donorDismissedAt"]: at } }),
    /** One rating per card: true only for the call that stored it. */
    rateCard: async (id, stars) => {
      const r = await DonationRequest.updateOne({ _id: id, isRated: { $ne: true } }, { $set: { isRated: true, rating: stars } });
      return r.modifiedCount === 1;
    },
    /** Adds the stars to the donor's average in one update, so two ratings never overwrite each other. */
    addDonorRating: (donorId, stars) => {
      const total = { $ifNull: ["$totalRatings", 0] };
      const sum = { $add: [{ $multiply: [{ $ifNull: ["$rating", 0] }, total] }, stars] };
      return Donor.updateOne({ _id: donorId }, [{ $set: { rating: { $round: [{ $divide: [sum, { $add: [total, 1] }] }, 2] }, totalRatings: { $add: [total, 1] } } }], { updatePipeline: true });
    },
    hideCampaign: (id, at) => BloodRequest.updateOne({ _id: id }, { $set: { seekerHiddenAt: at } }),
    listDonors: (ids) => Donor.find({ _id: { $in: ids } }).select("fullName bloodType district province userId nextAvailableDate location showExactDistance").lean(),
    listOpenCardsOfSeeker: (seekerUserId) => DonationRequest.find({ ...V2, seekerId: seekerUserId, "lc.final.status": null }).lean(),
    listOpenCardsOfDonor: (donorId, exceptCardId) =>
      DonationRequest.find({ ...V2, donorId, "lc.final.status": null, _id: { $ne: exceptCardId } }).lean(),
    listOpenCardsOfUnit: (unitId, exceptCardId) =>
      DonationRequest.find({ ...V2, "lc.unitId": unitId, "lc.final.status": null, _id: { $ne: exceptCardId } }).lean(),

    // ---- Commitment Lock (FD 8, D-22) and Unit claim (one candidate per Unit past Choose)
    // Single-document compare-and-set, so a donor can never hold two Locks.
    claimLock: async (donorId, cardId) => {
      const r = await Donor.updateOne(
        { _id: donorId, commitmentCardId: null },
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
    // Discovery, the rest-window job and the stats read these fields.
    setDonorEligibility: (donorId, from, until) =>
      Donor.updateOne(
        { _id: donorId },
        {
          $set: { isAvailable: false, lastDonationDate: from, nextAvailableDate: until, availabilityReconciled: false },
          $inc: { livesSaved: 1 },
        },
      ),
    hasDonationLog: async (cardId) => !!(await DonationLog.exists({ requestId: cardId })),
    // ---- states an interrupted run may have left behind (repair.js)
    listCommittedDonors: (limit) => Donor.find({ commitmentCardId: { $type: "objectId" } }).select("commitmentCardId").limit(limit).lean(),
    listCardsHeldBefore: (before, limit) =>
      DonationRequest.find({ ...V2, "lc.heldAt": { $lte: before }, "lc.final.status": null }).limit(limit).lean(),
    logDonation: (donorId, cardId, at) => DonationLog.create({ donorId, requestId: cardId, date: at }),

    // ---- Admin outcome effects on the donor (T-32, appeals)
    /** Closed - Unverified: presumed Not Eligible; not a donation (no log, no lives saved). */
    setPresumedRest: (donorId, cardId, from, until) =>
      Donor.updateOne(
        { _id: donorId },
        { $set: { isAvailable: false, nextAvailableDate: until, availabilityReconciled: false, presumedRestCardId: cardId } },
      ),
    /** Ends the presumed rest of this card now; the rest-window job makes the donor available again. */
    liftPresumedRest: async (donorId, cardId, now) => {
      const r = await Donor.updateOne(
        { _id: donorId, presumedRestCardId: cardId },
        { $set: { nextAvailableDate: now, availabilityReconciled: false, presumedRestCardId: null } },
      );
      return r.modifiedCount === 1;
    },
    /** An appeal changed Completed (Admin-verified): the donation record of this card is withdrawn. */
    revertDonation: async (donorId, cardId, now) => {
      const r = await DonationLog.deleteOne({ donorId, requestId: cardId });
      // The donor's last donation is again the one before it
      const last = await DonationLog.findOne({ donorId }).sort({ date: -1 }).select("date").lean();
      await Donor.updateOne(
        { _id: donorId },
        { $set: { lastDonationDate: last ? last.date : null, nextAvailableDate: now, availabilityReconciled: false }, ...(r.deletedCount ? { $inc: { livesSaved: -1 } } : {}) },
      );
    },
    fillUnitIfOpen: (unitId, cardId, at) =>
      RequestUnit.updateOne(
        { _id: unitId, state: "open", committedCardId: null },
        { $set: { state: "filled", committedCardId: cardId, filledAt: at }, $inc: { version: 1 } },
      ),

    // ---- Admin cases (FD 13). Every case write is a compare-and-set on `version`.
    createCaseOnce: (doc) =>
      AdminCase.findOneAndUpdate({ cardId: doc.cardId }, { $setOnInsert: doc }, { upsert: true, new: true }).lean(),
    getCase: (id) => AdminCase.findById(id).lean(),
    getCaseByCard: (cardId) => AdminCase.findOne({ cardId }).lean(),
    updateCase: (id, version, set) =>
      AdminCase.findOneAndUpdate({ _id: id, version }, { $set: set, $inc: { version: 1 } }, { new: true }).lean(),
    pushContact: (id, version, contact) =>
      AdminCase.findOneAndUpdate(
        { _id: id, version },
        { $push: { contacts: contact }, $set: { lastActivityAt: contact.at }, $inc: { version: 1 } },
        { new: true },
      ).lean(),
    /** One appeal per party per case: refused when that party already has one. */
    pushAppeal: (id, role, appeal) =>
      AdminCase.findOneAndUpdate({ _id: id, "appeals.role": { $ne: role } }, { $push: { appeals: appeal }, $inc: { version: 1 } }, { new: true }).lean(),
    decideAppeal: (caseId, appealId, set) => {
      const $set = {};
      for (const [k, v] of Object.entries(set)) $set[`appeals.$.${k}`] = v;
      return AdminCase.findOneAndUpdate(
        { _id: caseId, appeals: { $elemMatch: { _id: appealId, status: "pending" } } },
        { $set, $inc: { version: 1 } },
        { new: true },
      ).lean();
    },
    listCasesDueForPurge: (now, limit) =>
      AdminCase.find({ status: "closed", legalHold: false, retainUntil: { $lte: now } }).limit(limit).lean(),

    // ---- evidence (private storage; access is logged)
    addEvidence: async (doc) => (await CaseEvidence.create(doc)).toObject(),
    countEvidence: (caseId, byRole) => CaseEvidence.countDocuments({ caseId, byRole, deletedAt: null }),
    listEvidence: (caseId) => CaseEvidence.find({ caseId }).sort({ createdAt: 1 }).lean(),
    getEvidence: (id) => CaseEvidence.findById(id).lean(),
    setEvidence: (id, set) => CaseEvidence.updateOne({ _id: id }, { $set: set }),
    logEvidenceAccess: (doc) => CaseEvidenceAccess.create(doc),
    listEvidenceAccess: (caseId) => CaseEvidenceAccess.find({ caseId }).sort({ at: -1 }).limit(200).lean(),

    // ---- non-cooperation restrictions (FD 13)
    createRestriction: async (doc) => {
      try {
        return (await UserRestriction.create(doc)).toObject();
      } catch (err) {
        if (err && err.code === 11000) return null;
        throw err;
      }
    },
    getRestriction: (id) => UserRestriction.findById(id).lean(),
    getRestrictionOfCase: (caseId, role) => UserRestriction.findOne({ caseId, role }).lean(),
    listRestrictionsOfCase: (caseId) => UserRestriction.find({ caseId }).lean(),
    listActiveRestrictions: (userId, now) => UserRestriction.find({ userId, liftedAt: null, until: { $gt: now } }).lean(),
    activeRestriction: (userId, role, now) => UserRestriction.findOne({ userId, role, liftedAt: null, until: { $gt: now } }).lean(),
    /** Conditional update: `cond` must still hold. Returns true when written. */
    updateRestriction: async (id, cond, set) => {
      const r = await UserRestriction.updateOne({ _id: id, ...cond }, { $set: set });
      return r.modifiedCount === 1;
    },
    setDonorRestriction: (donorId, until) => Donor.updateOne({ _id: donorId }, { $set: { requestRestrictedUntil: until } }),
    clearDonorRestriction: (donorId, now) =>
      Donor.updateOne({ _id: donorId, requestRestrictedUntil: { $gt: now } }, { $set: { requestRestrictedUntil: null } }),

    // ---- donor contact limit (sendLimit.js). One atomic update decides, so parallel
    // sends from several devices or servers never pass the limit together.
    listSends: async (userId, since) => {
      const doc = await SendLimit.findOne({ userId }).select("sends").lean();
      return ((doc && doc.sends) || []).map((s) => s.at).filter((at) => at > since);
    },
    /** Adds all the tokens, or none. True when they were added. */
    reserveSends: async (userId, { tokens, now, since, limit, keepUntil }) => {
      const live = { $filter: { input: { $ifNull: ["$sends", []] }, cond: { $gt: ["$$this.at", since] } } };
      const update = [
        { $set: { sends: live } },
        {
          $set: {
            sends: {
              $cond: [
                { $lte: [{ $add: [{ $size: "$sends" }, tokens.length] }, limit] },
                { $concatArrays: ["$sends", { $literal: tokens.map((token) => ({ at: now, token })) }] },
                "$sends",
              ],
            },
            expiresAt: keepUntil,
          },
        },
      ];
      const run = () => SendLimit.findOneAndUpdate({ userId }, update, { upsert: true, new: true, updatePipeline: true }).lean();
      const doc = await run().catch((e) => {
        // Two first sends created the document at once: it exists now
        if (e && e.code === 11000) return run();
        throw e;
      });
      return doc.sends.some((s) => s.token === tokens[0]);
    },
    releaseSends: (userId, tokens) => SendLimit.updateOne({ userId }, { $pull: { sends: { token: { $in: tokens } } } }),
    setSendNotifyAt: (userId, at) => SendLimit.updateOne({ userId }, { $set: { notifyAt: at } }),
    listDueSendNotices: (now, limit) => SendLimit.find({ notifyAt: { $lte: now } }).limit(limit).select("userId notifyAt").lean(),
    /** True only for the caller that took this notice. */
    clearSendNotice: async (userId, notifyAt) => (await SendLimit.updateOne({ userId, notifyAt }, { $set: { notifyAt: null } })).modifiedCount === 1,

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
