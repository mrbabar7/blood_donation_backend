// In-memory world for the new Request Lifecycle service tests: a fake repository
// with the same functions as services/requestLifecycle/repo.js, a fake In-App store
// and a fake clock. Not a test file itself.
const { createRequestLifecycleService } = require("../../services/requestLifecycle/service");
const { FINAL } = require("../../services/requestLifecycle/statuses");
const { check } = require("../../services/requestLifecycle/requestability");
const { donorVisibleTo, exactAreaRegex } = require("../../utils/donorMatching");

const H = 3600 * 1000;
const T0 = Date.UTC(2026, 0, 5, 4, 0, 0); // 09:00 PKT

let seq = 0;
const id = (p) => `${p}${(++seq).toString().padStart(4, "0")}`;
const copy = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));

function makeWorld() {
  const db = { urdu: new Set(), donors: [], addresses: [], requests: [], units: [], cards: [], events: [], notes: [], blocks: [], donationLogs: [], pushes: [], emits: [], cases: [], evidence: [], access: [], restrictions: [], files: [], sendLimits: new Map() };
  const clock = { now: T0 };
  const repo = {
    getUserLanguage: async (userId) => (db.urdu.has(String(userId)) ? "ur" : "en"),
    forgetPartyName: async ({ seekerUserId, donorId }) => {
      const of = (test) => db.cards.filter(test).map((c) => c._id);
      const named = { donor: seekerUserId ? of((c) => c.seekerId === String(seekerUserId)) : [], seeker: donorId ? of((c) => c.donorId === String(donorId)) : [] };
      for (const n of db.notes) if ((named[n.data.role] || []).includes(n.data.cardId)) delete n.data.party;
    },
    getDonor: async (donorId) => copy(db.donors.find((d) => d._id === String(donorId))) || null,
    getDonorByUserId: async (userId) => copy(db.donors.find((d) => d.userId === String(userId))) || null,
    isBlockedBetween: async (a, b) => db.blocks.some(([x, y]) => (x === a && y === b) || (x === b && y === a)),
    getAddress: async (aid, uid) => copy(db.addresses.find((a) => a._id === aid && a.user === uid)) || null,
    getPrimaryAddress: async (uid) => copy(db.addresses.find((a) => a.user === uid && a.isPrimary)) || null,
    findOpenV2Card: async (s, d) => db.cards.find((c) => c.seekerId === s && c.donorId === String(d) && !c.lc.final.status) || null,
    lastRejectionAt: async (s, d, since) => {
      const hits = db.cards
        .filter((c) => c.seekerId === s && c.donorId === String(d) && c.lc.final.status === FINAL.REJECTED && new Date(c.lc.final.at) > since)
        .map((c) => new Date(c.lc.final.at).getTime());
      return hits.length ? new Date(Math.max(...hits)) : null;
    },
    createRequest: async (doc) => {
      const r = { _id: id("req"), version: 0, createdAt: new Date(clock.now), ...copy(doc) };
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
      const u = { _id: id("unit"), state: "open", attemptCardIds: [], offerUntil: null, ...copy(doc), requestId: String(doc.requestId) };
      db.units.push(u);
      return copy(u);
    },
    getUnit: async (uid) => copy(db.units.find((u) => u._id === String(uid))) || null,
    addUnitAttempt: async (uid, cid) => db.units.find((u) => u._id === String(uid)).attemptCardIds.push(cid),
    listUnitsOfRequest: async (rid) => copy(db.units.filter((u) => u.requestId === String(rid)).sort((a, b) => a.index - b.index)),
    updateUnit: async (uid, set) => Object.assign(db.units.find((u) => u._id === String(uid)), copy(set)),
    listDueCampaigns: async (now, limit) =>
      copy(db.requests.filter((r) => r.campaign && r.campaign.nextAt && new Date(r.campaign.nextAt) <= now).slice(0, limit).map((r) => ({ _id: r._id }))),
    // The same rules and order as donorPages.js, which tests/donorPages.db.test.js runs on
    // a real database.
    pageDonorsToAsk: async (spec, { after = null, take }) => {
      const { seekerUserId, bloodGroup, city, province, near, now } = spec;
      const ok = await Promise.all(
        db.donors.map(async (d) => d.bloodType === bloodGroup && donorVisibleTo(d, { ...near, city }) && (await check(repo, { seekerUserId, donorId: d._id, now })).ok),
      );
      const count = (d, stage) => db.cards.filter((c) => c.donorId === d._id && !c.lc.final.status && c.lc.stage === stage).length;
      const same = (a, b) => !!a && !!b && exactAreaRegex(b).test(a);
      const all = db.donors
        .filter((d, i) => ok[i] && (!province || same(d.district, city) || same(d.province, province) || !d.province))
        .map((d) => {
          const [pending, accepted] = [count(d, "pending"), count(d, "accepted")];
          return { donor: copy(d), pending, accepted, tier: (same(d.district, city) ? 0 : 2) + (pending + accepted ? 1 : 0) };
        });
      const key = (r) => [r.tier, r.pending + r.accepted, r.donor.fullName, r.donor._id];
      const cmp = (a, b) => a.map((x, i) => (x < b[i] ? -1 : x > b[i] ? 1 : 0)).find(Boolean) || 0;
      const rows = all.sort((a, b) => cmp(key(a), key(b))).filter((r) => !after || cmp(key(r), [after.tier, after.open, after.name, after.id]) > 0);
      return { rows: rows.slice(0, take), more: rows.length > take, total: after ? null : all.length };
    },
    createCard: async (doc, { oneCardPerUnit = false } = {}) => {
      if (oneCardPerUnit && db.cards.some((c) => c.lc.unitId === String(doc.lc.unitId) && !c.lc.final.status)) {
        throw Object.assign(new Error("dup"), { code: 11000, unitTaken: true });
      }
      if (repo.failNextCreateWithDuplicate) {
        repo.failNextCreateWithDuplicate = false;
        const e = new Error("dup");
        e.code = 11000;
        throw e;
      }
      const c = { _id: id("card"), engine: "v2", createdAt: new Date(clock.now), contactRevealedAt: null, ...copy(doc), donorId: String(doc.donorId) };
      db.cards.push(c);
      return copy(c);
    },
    getCard: async (cid) => copy(db.cards.find((c) => c._id === String(cid))) || null,
    setDonorEligibility: async (donorId, from, until) => {
      const d = db.donors.find((x) => x._id === String(donorId));
      Object.assign(d, { isAvailable: false, lastDonationDate: from, nextAvailableDate: until, availabilityReconciled: false, livesSaved: (d.livesSaved || 0) + 1 });
    },
    hasDonationLog: async (cardId) => db.donationLogs.some((l) => l.requestId === String(cardId)),
    listCommittedDonors: async () => copy(db.donors.filter((d) => d.commitmentCardId)),
    listCardsHeldBefore: async (before) => copy(db.cards.filter((c) => !c.lc.final.status && c.lc.heldAt && new Date(c.lc.heldAt) <= before)),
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
    listCampaignsOfSeeker: async (uid, limit) => copy(db.requests.filter((r) => String(r.seekerId) === String(uid) && r.campaign && !r.seekerHiddenAt).slice(-limit).reverse()),
    listOpenCampaignsOfSeeker: async (uid) => copy(db.requests.filter((r) => String(r.seekerId) === String(uid) && r.campaign && ["active", "awaiting_decision", "closing"].includes(r.campaign.status))),
    listCardsOfSeeker: async (uid, limit) => copy(db.cards.filter((c) => c.seekerId === String(uid) && c.lc.method !== "streak" && !c.seekerHiddenAt).slice(-limit).reverse()),
    listCardsOfDonor: async (did, limit) => copy(db.cards.filter((c) => c.donorId === String(did) && !c.donorDismissedAt).slice(-limit).reverse()),
    listDonors: async (ids) => copy(db.donors.filter((d) => ids.includes(d._id))),
    hideCard: async (cid, role, at) => {
      const c = db.cards.find((x) => x._id === String(cid));
      c[role === "seeker" ? "seekerHiddenAt" : "donorDismissedAt"] = at;
    },
    rateCard: async (cid, stars) => {
      const c = db.cards.find((x) => x._id === String(cid));
      if (!c || c.isRated) return false;
      Object.assign(c, { isRated: true, rating: stars });
      return true;
    },
    addDonorRating: async (did, stars) => {
      const d = db.donors.find((x) => x._id === String(did));
      const total = d.totalRatings || 0;
      Object.assign(d, { rating: Math.round((((d.rating || 0) * total + stars) / (total + 1)) * 100) / 100, totalRatings: total + 1 });
    },
    hideCampaign: async (rid, at) => Object.assign(db.requests.find((r) => r._id === String(rid)), { seekerHiddenAt: at }),
    listOpenCardsOfSeeker: async (uid) => copy(db.cards.filter((c) => c.seekerId === String(uid) && !c.lc.final.status)),
    listOpenCardsOfDonor: async (donorId, except) =>
      copy(db.cards.filter((c) => c.donorId === String(donorId) && !c.lc.final.status && c._id !== String(except))),
    listOpenCardsOfUnit: async (unitId, except) =>
      copy(db.cards.filter((c) => c.lc.unitId === String(unitId) && !c.lc.final.status && c._id !== String(except))),
    claimLock: async (donorId, cardId) => {
      const d = db.donors.find((x) => x._id === String(donorId));
      if (!d || d.commitmentCardId) return false;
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
    // ---- Admin outcome effects (T-32, appeals)
    setPresumedRest: async (donorId, cardId, from, until) => {
      const d = db.donors.find((x) => x._id === String(donorId));
      Object.assign(d, { isAvailable: false, nextAvailableDate: until, availabilityReconciled: false, presumedRestCardId: String(cardId) });
    },
    liftPresumedRest: async (donorId, cardId, now) => {
      const d = db.donors.find((x) => x._id === String(donorId));
      if (!d || d.presumedRestCardId !== String(cardId)) return false;
      Object.assign(d, { nextAvailableDate: now, availabilityReconciled: false, presumedRestCardId: null });
      return true;
    },
    revertDonation: async (donorId, cardId, now) => {
      const d = db.donors.find((x) => x._id === String(donorId));
      const i = db.donationLogs.findIndex((l) => l.donorId === String(donorId) && l.requestId === String(cardId));
      if (i >= 0) {
        db.donationLogs.splice(i, 1);
        d.livesSaved = (d.livesSaved || 0) - 1;
      }
      Object.assign(d, { nextAvailableDate: now, availabilityReconciled: false });
    },
    fillUnitIfOpen: async (unitId, cardId, at) => {
      const u = db.units.find((x) => x._id === String(unitId));
      if (u && u.state === "open" && !u.committedCardId) Object.assign(u, { state: "filled", committedCardId: String(cardId), filledAt: at });
    },
    // ---- cases
    createCaseOnce: async (doc) => {
      let c = db.cases.find((x) => x.cardId === String(doc.cardId));
      if (!c) {
        c = { _id: id("case"), version: 0, contacts: [], appeals: [], restrictedRoles: [], legalHold: false, assignedAdminId: null, outcome: {}, closedAt: null, retainUntil: null, ...copy(doc), cardId: String(doc.cardId), donorId: String(doc.donorId) };
        db.cases.push(c);
      }
      return copy(c);
    },
    getCase: async (cid) => copy(db.cases.find((c) => c._id === String(cid))) || null,
    getCaseByCard: async (cardId) => copy(db.cases.find((c) => c.cardId === String(cardId))) || null,
    updateCase: async (cid, version, set) => {
      const c = db.cases.find((x) => x._id === String(cid) && x.version === version);
      if (!c) return null;
      Object.assign(c, copy(set));
      c.version += 1;
      return copy(c);
    },
    pushContact: async (cid, version, contact) => {
      const c = db.cases.find((x) => x._id === String(cid) && x.version === version);
      if (!c) return null;
      c.contacts.push({ _id: id("contact"), ...copy(contact) });
      c.version += 1;
      return copy(c);
    },
    pushAppeal: async (cid, role, appeal) => {
      const c = db.cases.find((x) => x._id === String(cid));
      if (!c || c.appeals.some((a) => a.role === role)) return null;
      c.appeals.push({ _id: id("appeal"), ...copy(appeal), userId: String(appeal.userId) });
      c.version += 1;
      return copy(c);
    },
    decideAppeal: async (cid, aid, set) => {
      const c = db.cases.find((x) => x._id === String(cid));
      const a = c && c.appeals.find((x) => x._id === String(aid) && x.status === "pending");
      if (!a) return null;
      Object.assign(a, copy(set));
      c.version += 1;
      return copy(c);
    },
    listCasesDueForPurge: async (now) => copy(db.cases.filter((c) => c.status === "closed" && !c.legalHold && c.retainUntil && new Date(c.retainUntil) <= now)),
    addEvidence: async (doc) => {
      const e = { _id: id("ev"), tier: null, deletedAt: null, createdAt: new Date(clock.now), ...copy(doc), caseId: String(doc.caseId) };
      db.evidence.push(e);
      return copy(e);
    },
    countEvidence: async (caseId, byRole) => db.evidence.filter((e) => e.caseId === String(caseId) && e.byRole === byRole && !e.deletedAt).length,
    listEvidence: async (caseId) => copy(db.evidence.filter((e) => e.caseId === String(caseId))),
    getEvidence: async (eid) => copy(db.evidence.find((e) => e._id === String(eid))) || null,
    setEvidence: async (eid, set) => Object.assign(db.evidence.find((e) => e._id === String(eid)), copy(set)),
    logEvidenceAccess: async (doc) => db.access.push(copy(doc)),
    listEvidenceAccess: async (caseId) => copy(db.access.filter((a) => a.caseId === String(caseId))),
    // ---- restrictions
    createRestriction: async (doc) => {
      if (db.restrictions.some((r) => r.caseId === String(doc.caseId) && r.role === doc.role)) return null;
      const r = { _id: id("restr"), liftedAt: null, appeal: { status: null }, ...copy(doc), caseId: String(doc.caseId), userId: String(doc.userId) };
      db.restrictions.push(r);
      return copy(r);
    },
    getRestriction: async (rid) => copy(db.restrictions.find((r) => r._id === String(rid))) || null,
    getRestrictionOfCase: async (caseId, role) => copy(db.restrictions.find((r) => r.caseId === String(caseId) && r.role === role)) || null,
    listRestrictionsOfCase: async (caseId) => copy(db.restrictions.filter((r) => r.caseId === String(caseId))),
    listActiveRestrictions: async (userId, now) => copy(db.restrictions.filter((r) => r.userId === String(userId) && !r.liftedAt && new Date(r.until) > now)),
    activeRestriction: async (userId, role, now) =>
      copy(db.restrictions.find((r) => r.userId === String(userId) && r.role === role && !r.liftedAt && new Date(r.until) > now)) || null,
    updateRestriction: async (rid, cond, set) => {
      const r = db.restrictions.find((x) => x._id === String(rid));
      const get = (o, k) => k.split(".").reduce((v, p) => (v == null ? v : v[p]), o);
      if (!r || !Object.entries(cond).every(([k, v]) => (get(r, k) == null ? null : get(r, k)) === v)) return false;
      for (const [k, v] of Object.entries(copy(set))) {
        const parts = k.split(".");
        let o = r;
        for (const part of parts.slice(0, -1)) o = o[part] = o[part] || {};
        o[parts[parts.length - 1]] = v;
      }
      return true;
    },
    setDonorRestriction: async (donorId, until) => (db.donors.find((d) => d._id === String(donorId)).requestRestrictedUntil = until),
    clearDonorRestriction: async (donorId) => (db.donors.find((d) => d._id === String(donorId)).requestRestrictedUntil = null),
    // ---- donor contact limit
    listSends: async (uid, since) => ((db.sendLimits.get(String(uid)) || {}).sends || []).map((s) => s.at).filter((at) => at > since),
    reserveSends: async (uid, { tokens, now, since, limit }) => {
      const doc = db.sendLimits.get(String(uid)) || { sends: [], notifyAt: null };
      db.sendLimits.set(String(uid), doc);
      doc.sends = doc.sends.filter((s) => s.at > since);
      if (doc.sends.length + tokens.length > limit) return false;
      doc.sends.push(...tokens.map((token) => ({ at: now, token })));
      return true;
    },
    releaseSends: async (uid, tokens) => {
      const doc = db.sendLimits.get(String(uid));
      doc.sends = doc.sends.filter((s) => !tokens.includes(s.token));
    },
    setSendNotifyAt: async (uid, at) => void (db.sendLimits.get(String(uid)).notifyAt = at),
    listDueSendNotices: async (now) => [...db.sendLimits].filter(([, d]) => d.notifyAt && d.notifyAt <= now).map(([userId, d]) => ({ userId, notifyAt: d.notifyAt })),
    clearSendNotice: async (uid, at) => {
      const doc = db.sendLimits.get(String(uid));
      if (!doc.notifyAt || +doc.notifyAt !== +at) return false;
      doc.notifyAt = null;
      return true;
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
  // Private evidence storage stand-in: keeps files in memory, signs fake links.
  const storage = {
    save: async (file, folder) => {
      const key = `${folder}/f${db.files.length + 1}`;
      db.files.push({ key, bytes: file.buffer.length });
      return { mimeType: file.mimetype, bytes: file.buffer.length, storage: { provider: "memory", publicId: key, format: "pdf" } };
    },
    signedUrl: async (s, ttl) => `https://files.test/${s.publicId}?ttl=${ttl}`,
    remove: async (s) => {
      db.files = db.files.filter((f) => f.key !== s.publicId);
    },
  };
  const svc = createRequestLifecycleService({ repo, inApp, push, storage, clock: () => new Date(clock.now) });

  // people
  const seeker = "user-seeker";
  const donorUser = "user-donor";
  db.addresses.push({ _id: "addr1", user: seeker, isPrimary: true, fullName: "Ali", phone: "0300-1111111", province: "Punjab", city: "Lahore", addressLine: "12 Mall Road" });
  db.addresses.push({ _id: "addr2", user: seeker, isPrimary: false, fullName: "Ali", phone: "0300-1111111", province: "Sindh", city: "Karachi", addressLine: "5 Clifton" });
  db.donors.push({ _id: "donor1", userId: donorUser, fullName: "Bilal", bloodType: "O+", mobileNumber: "0311-2222222", isAvailable: true, availabilitySwitch: null, nextAvailableDate: null, isSuspended: false, commitmentCardId: null });
  const addDonor = (n) => {
    const d = { _id: `donor${n}`, userId: `user-donor${n}`, fullName: `Donor ${n}`, bloodType: "O+", mobileNumber: `0311-00000${n}`, isAvailable: true, availabilitySwitch: null, nextAvailableDate: null, isSuspended: false, commitmentCardId: null };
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

