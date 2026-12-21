// In-memory world for the new Request Lifecycle service tests: a fake repository
// with the same functions as services/requestLifecycle/repo.js, a fake In-App store
// and a fake clock. Not a test file itself.
const { createRequestLifecycleService } = require("../../services/requestLifecycle/service");
const { FINAL } = require("../../services/requestLifecycle/statuses");

const H = 3600 * 1000;
const T0 = Date.UTC(2026, 0, 5, 4, 0, 0); // 09:00 PKT

let seq = 0;
const id = (p) => `${p}${(++seq).toString().padStart(4, "0")}`;
const copy = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));

function makeWorld() {
  const db = { donors: [], addresses: [], requests: [], units: [], cards: [], events: [], notes: [], blocks: [], legacyOpen: [], completionBlocked: new Set(), donationLogs: [], pushes: [], emits: [] };
  const clock = { now: T0 };
  const repo = {
    getDonor: async (donorId) => copy(db.donors.find((d) => d._id === String(donorId))) || null,
    getDonorByUserId: async (userId) => copy(db.donors.find((d) => d.userId === String(userId))) || null,
    isBlockedBetween: async (a, b) => db.blocks.some(([x, y]) => (x === a && y === b) || (x === b && y === a)),
    seekerCompletionBlock: async (s) => (db.completionBlocked.has(s) ? "legacy1" : null),
    getAddress: async (aid, uid) => copy(db.addresses.find((a) => a._id === aid && a.user === uid)) || null,
    getPrimaryAddress: async (uid) => copy(db.addresses.find((a) => a.user === uid && a.isPrimary)) || null,
    findOpenLegacyRequest: async (s, d) => db.legacyOpen.find((r) => r.seekerId === s && r.donorId === String(d)) || null,
    findOpenV2Card: async (s, d) => db.cards.find((c) => c.seekerId === s && c.donorId === String(d) && !c.lc.final.status) || null,
    lastRejectionAt: async (s, d, since) => {
      const hits = db.cards
        .filter((c) => c.seekerId === s && c.donorId === String(d) && c.lc.final.status === FINAL.REJECTED && new Date(c.lc.final.at) > since)
        .map((c) => new Date(c.lc.final.at).getTime());
      return hits.length ? new Date(Math.max(...hits)) : null;
    },
    createRequest: async (doc) => {
      const r = { _id: id("req"), version: 0, ...copy(doc) };
      db.requests.push(r);
      return copy(r);
    },
    getRequest: async (rid) => copy(db.requests.find((r) => r._id === String(rid))) || null,
    casRequest: async (rid, version, set) => {
      const r = db.requests.find((x) => x._id === String(rid) && x.version === version);
      if (!r) return null;
      Object.assign(r, copy(set));
      r.version += 1;
      return copy(r);
    },
    createUnit: async (doc) => {
      const u = { _id: id("unit"), state: "open", attemptCardIds: [], ...copy(doc) };
      db.units.push(u);
      return copy(u);
    },
    getUnit: async (uid) => copy(db.units.find((u) => u._id === String(uid))) || null,
    addUnitAttempt: async (uid, cid) => db.units.find((u) => u._id === String(uid)).attemptCardIds.push(cid),
    createCard: async (doc) => {
      if (repo.failNextCreateWithDuplicate) {
        repo.failNextCreateWithDuplicate = false;
        const e = new Error("dup");
        e.code = 11000;
        throw e;
      }
      const c = { _id: id("card"), engine: "v2", status: "lifecycle_v2", createdAt: new Date(clock.now), contactRevealedAt: null, ...copy(doc), donorId: String(doc.donorId) };
      db.cards.push(c);
      return copy(c);
    },
    getCard: async (cid) => copy(db.cards.find((c) => c._id === String(cid))) || null,
    setDonorEligibility: async (donorId, from, until) => {
      const d = db.donors.find((x) => x._id === String(donorId));
      Object.assign(d, { isAvailable: false, lastDonationDate: from, nextAvailableDate: until, availabilityReconciled: false, livesSaved: (d.livesSaved || 0) + 1 });
    },
    logDonation: async (donorId, cardId, at) => db.donationLogs.push({ donorId: String(donorId), requestId: String(cardId), date: at }),
    casCard: async (cid, version, lc, extraSet = {}) => {
      if (repo.loseNextCas) {
        repo.loseNextCas = false;
        return null;
      }
      const c = db.cards.find((x) => x._id === String(cid) && (x.lc.version || 0) === version);
      if (!c) return null;
      c.lc = copy(lc);
      Object.assign(c, copy(extraSet));
      return copy(c);
    },
    setOpenCardsLocation: async (rid, loc) =>
      db.cards.filter((c) => c.lc.parentRequestId === String(rid) && !c.lc.final.status).forEach((c) => (c.seekerLocation = copy(loc))),
    listCardsOfRequest: async (rid) => copy(db.cards.filter((c) => c.lc.parentRequestId === String(rid))),
    listDueCards: async (now, limit) =>
      copy(
        db.cards
          .filter((c) => c.lc.nextDeadlineAt && new Date(c.lc.nextDeadlineAt) <= now)
          .sort((a, b) => new Date(a.lc.nextDeadlineAt) - new Date(b.lc.nextDeadlineAt))
          .slice(0, limit)
          .map((c) => ({ _id: c._id })),
      ),
    listDueReminderCards: async (now, limit) =>
      copy(db.cards.filter((c) => c.lc.nextReminderAt && new Date(c.lc.nextReminderAt) <= now).slice(0, limit).map((c) => ({ _id: c._id }))),
    markReminders: async (cid, version, keys, at, nextAt) => {
      const c = db.cards.find((x) => x._id === String(cid) && (x.lc.version || 0) === version);
      if (!c) return false;
      c.lc.reminders = { ...(c.lc.reminders || {}), ...Object.fromEntries(keys.map((k) => [k, at])) };
      c.lc.nextReminderAt = nextAt;
      return true;
    },
    listCardsOfSeeker: async (uid, limit) => copy(db.cards.filter((c) => c.seekerId === String(uid)).slice(-limit).reverse()),
    listCardsOfDonor: async (did, limit) => copy(db.cards.filter((c) => c.donorId === String(did)).slice(-limit).reverse()),
    listOpenCardsOfSeeker: async (uid) => copy(db.cards.filter((c) => c.seekerId === String(uid) && !c.lc.final.status)),
    listOpenCardsOfDonor: async (donorId, except) =>
      copy(db.cards.filter((c) => c.donorId === String(donorId) && !c.lc.final.status && c._id !== String(except))),
    listOpenCardsOfUnit: async (unitId, except) =>
      copy(db.cards.filter((c) => c.lc.unitId === String(unitId) && !c.lc.final.status && c._id !== String(except))),
    claimLock: async (donorId, cardId) => {
      const d = db.donors.find((x) => x._id === String(donorId));
      if (!d || d.commitmentCardId || d.activeDonationRequestId) return false;
      d.commitmentCardId = String(cardId);
      return true;
    },
    releaseLock: async (donorId, cardId) => {
      const d = db.donors.find((x) => x._id === String(donorId));
      if (d && d.commitmentCardId === String(cardId)) d.commitmentCardId = null;
    },
    claimUnit: async (unitId, cardId) => {
      const u = db.units.find((x) => x._id === String(unitId));
      if (!u || u.committedCardId || u.state !== "open") return false;
      Object.assign(u, { committedCardId: String(cardId), state: "in_progress" });
      return true;
    },
    releaseUnit: async (unitId, cardId) => {
      const u = db.units.find((x) => x._id === String(unitId));
      if (u && u.committedCardId === String(cardId) && u.state === "in_progress") Object.assign(u, { committedCardId: null, state: "open" });
    },
    fillUnit: async (unitId, cardId, at) => {
      const u = db.units.find((x) => x._id === String(unitId));
      if (u && ["open", "in_progress"].includes(u.state)) Object.assign(u, { state: "filled", committedCardId: String(cardId), filledAt: at });
    },
    appendEvent: async (ev) => {
      if (db.events.some((e) => e.eventKey === ev.eventKey)) return false;
      db.events.push(copy(ev));
      return true;
    },
  };
  const inApp = {
    recordOnce: async (n) => {
      if (db.notes.some((x) => x.userId === String(n.userId) && x.eventKey === n.eventKey)) return { created: false };
      db.notes.push({ ...copy(n), userId: String(n.userId) });
      return { created: true, id: `note${db.notes.length}` };
    },
  };
  const push = {
    pushTo: async (userId, n) => {
      db.pushes.push({ userId: String(userId), ...copy(n) });
      return true;
    },
    emitInApp: (userId, payload) => db.emits.push({ userId: String(userId), ...copy(payload) }),
  };
  const svc = createRequestLifecycleService({ repo, inApp, push, clock: () => new Date(clock.now) });

  // people
  const seeker = "user-seeker";
  const donorUser = "user-donor";
  db.addresses.push({ _id: "addr1", user: seeker, isPrimary: true, fullName: "Ali", phone: "0300-1111111", province: "Punjab", city: "Lahore", addressLine: "12 Mall Road" });
  db.addresses.push({ _id: "addr2", user: seeker, isPrimary: false, fullName: "Ali", phone: "0300-1111111", province: "Sindh", city: "Karachi", addressLine: "5 Clifton" });
  db.donors.push({ _id: "donor1", userId: donorUser, fullName: "Bilal", bloodType: "O+", mobileNumber: "0311-2222222", isAvailable: true, availabilitySwitch: null, nextAvailableDate: null, isSuspended: false, activeDonationRequestId: null, commitmentCardId: null, acceptBlockedUntil: null });
  const addDonor = (n) => {
    const d = { _id: `donor${n}`, userId: `user-donor${n}`, fullName: `Donor ${n}`, bloodType: "O+", mobileNumber: `0311-00000${n}`, isAvailable: true, availabilitySwitch: null, nextAvailableDate: null, isSuspended: false, activeDonationRequestId: null, commitmentCardId: null, acceptBlockedUntil: null };
    db.donors.push(d);
    return d;
  };
  const addSeeker = (userId) => {
    db.addresses.push({ _id: `addr-${userId}`, user: userId, isPrimary: true, fullName: userId, phone: "0300", province: "Punjab", city: "Lahore", addressLine: "1 Road" });
    return userId;
  };
  return { db, repo, svc, clock, seeker, donorUser, addDonor, addSeeker, advance: (h) => (clock.now += h * H) };
}

module.exports = { makeWorld, T0, H };

