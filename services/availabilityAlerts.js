// Donor availability alert, "Notify me when available" (D-61, FD §15.1; UI/UX §R).
//
// One row per seeker and donor (models/availabilitySubscriptionModel.js):
//   notifiedAt null                    alert on
//   notifiedAt set, cancelledAt null   delivered: used up, sends nothing more
//   notifiedAt set, cancelledAt set    cancelled by the seeker
// Rows written before `cancelledAt` existed read correctly, so nothing is migrated:
// waiting alerts still wait and delivered ones are never sent again.
//
// An alert is sent only when the same check that a new request goes through says
// this seeker can send one now (requestability.js): the rest period ended, the
// Availability switch is on, the donor is not committed in either engine and no
// restriction applies. Otherwise it stays on. It is checked again when something
// changes for the donor (a rest ends, the switch turns on, a commitment ends, a
// restriction is lifted) and by a regular sweep, which also covers restrictions that
// simply run out.
const TEXT = {
  en: {
    title: "Donor Available",
    push: "A donor you follow is now available for new blood requests.",
    inApp: (name) => `${name} is now available to receive new blood requests in the app. Open the profile if you still need a donor.`,
  },
  ur: {
    title: "عطیہ دہندہ دستیاب ہے",
    push: "جس عطیہ دہندہ کی آپ نے اطلاع مانگی تھی وہ اب خون کی نئی درخواستوں کے لیے دستیاب ہے۔",
    inApp: (name) => `${name} اب ایپ میں خون کی نئی درخواستیں لینے کے لیے دستیاب ہیں۔ اگر آپ کو اب بھی عطیہ دہندہ چاہیے تو پروفائل کھولیں۔`,
  },
};
// Donor-side reasons for which the alert is offered. The answer never says which.
const OFFERED_FOR = new Set(["DONOR_RESTING", "DONOR_RESTRICTED", "DONOR_COMMITTED", "DONOR_UNAVAILABLE"]);

/** What the seeker sees: { state: "none" | "on" | "delivered" | "cancelled", at }. */
function alertStateOf(row) {
  if (!row) return { state: "none", at: null };
  if (!row.notifiedAt) return { state: "on", at: row.subscribedAt || null };
  if (row.cancelledAt) return { state: "cancelled", at: row.cancelledAt };
  return { state: "delivered", at: row.notifiedAt };
}

function createAvailabilityAlerts({ store, check, inApp, push, clock = () => new Date(), log = console }) {
  /** Sends one waiting alert if its donor can take a request from its seeker now. */
  async function deliverOne(row, donor) {
    const verdict = await check({ seekerUserId: row.seekerId, donorId: row.donorId, now: clock() });
    if (!verdict.ok) return false;
    const link = `/donor-profile/${row.donorId}`;
    // The In-App record first, once per alert: a retry after a crash finds it and
    // only marks the alert as used up. A Push that fails loses nothing.
    const text = TEXT[(await store.languageOf(row.seekerId)) === "ur" ? "ur" : "en"];
    const { created, id } = await inApp.recordOnce({
      userId: row.seekerId,
      eventKey: `availability:${row._id}:${new Date(row.subscribedAt).getTime()}`,
      category: "status",
      title: text.title,
      message: text.inApp(donor.fullName),
      link,
      data: { type: "donor_available", link },
    });
    await store.markDelivered(row._id, row.subscribedAt, clock());
    if (!created) return false;
    const data = { type: "donor_available", link };
    push.emitInApp(row.seekerId, { _id: id, userId: String(row.seekerId), category: "status", title: text.title, message: text.inApp(donor.fullName), link, isRead: false, createdAt: clock(), data, ...data, priority: "normal", pushCategory: "status" });
    await push.pushTo(row.seekerId, { title: text.title, message: text.push, category: "status", data });
    return true;
  }

  /** Checks the waiting alerts of one donor, or of every donor. Returns how many were sent. */
  async function run(donorId = null) {
    let sent = 0;
    for (const id of donorId ? [donorId] : await store.waitingDonorIds()) {
      try {
        const donor = await store.getDonor(id);
        // Cheap facts first; the full check runs per seeker
        if (!donor || !store.mayTakeRequests(donor, clock())) continue;
        for (const row of await store.waitingRows(id)) {
          try {
            if (await deliverOne(row, donor)) sent += 1;
          } catch (err) {
            log.error("[availability alert] not sent, will retry:", err && err.message); // still waiting
          }
        }
      } catch (err) {
        log.error("[availability alert] donor check failed:", err && err.message);
      }
    }
    return sent;
  }

  return { run };
}

// ------------------------------------------------------------------ production wiring
function mongoStore() {
  const { Donor } = require("../models/formModel");
  const Alert = require("../models/availabilitySubscriptionModel");
  const { evaluate } = require("./requestLifecycle/requestability");
  return {
    waitingDonorIds: () => Alert.distinct("donorId", { notifiedAt: null }),
    waitingRows: (donorId) => Alert.find({ donorId, notifiedAt: null }).sort({ subscribedAt: 1 }).lean(),
    getDonor: (id) => Donor.findById(id).lean(),
    languageOf: require("./requestLifecycle/repo").createMongoRepo().getUserLanguage,
    mayTakeRequests: (donor, now) => evaluate({ donor, seekerUserId: null }, now).ok,
    markDelivered: (id, subscribedAt, at) => Alert.updateOne({ _id: id, notifiedAt: null, subscribedAt }, { $set: { notifiedAt: at } }),
  };
}

let instance = null;
function alerts() {
  if (!instance) {
    const requestability = require("./requestLifecycle/requestability");
    const repo = require("./requestLifecycle/repo").createMongoRepo();
    instance = createAvailabilityAlerts({
      store: mongoStore(),
      check: (args) => requestability.check(repo, args),
      inApp: require("./requestLifecycle/inApp"),
      push: require("./requestLifecycle/push").createPush(),
    });
  }
  return instance;
}

/** Something changed for this donor: check their waiting alerts, without making the caller wait. */
function recheckDonorAlerts(donorId) {
  if (!donorId) return;
  setImmediate(async () => {
    try {
      // A rest period that has just ended or was lifted is written first
      const donor = await require("../models/formModel").Donor.findById(donorId);
      if (donor) await require("./donorAvailabilityService").reconcileDonorAvailability(donor);
      await alerts().run(donorId);
    } catch (err) {
      console.error("[availability alert] recheck failed:", err && err.message);
    }
  });
}

const sweepAlerts = () => alerts().run();

/** Whether this seeker can request this donor now, and whether the alert is offered. */
async function availabilityFor({ seekerUserId, donorId }) {
  const requestability = require("./requestLifecycle/requestability");
  const repo = require("./requestLifecycle/repo").createMongoRepo();
  const verdict = await requestability.check(repo, { seekerUserId, donorId });
  return { requestable: verdict.ok, alertOffered: OFFERED_FOR.has(verdict.code) };
}

module.exports = { createAvailabilityAlerts, mongoStore, alertStateOf, recheckDonorAlerts, sweepAlerts, availabilityFor, OFFERED_FOR, PUSH_TEXT: TEXT.en.push };
