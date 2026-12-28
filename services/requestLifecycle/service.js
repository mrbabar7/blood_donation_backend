// The new Request Lifecycle service (engine "v2", Phase 1). It loads a card, runs the
// pure state machine (stateMachine.js), writes the result with a compare-and-set on
// lc.version, records history and notifies. Everything it touches goes through
// `repo` (repo.js in production, an in-memory fake in tests) and `clock`.
//
// Step 3 serves: create a Simple request, edit notes and location, read a card,
// and the actions Accept, Can't Help Now and Cancel Request.
const sm = require("./stateMachine");
const requestability = require("./requestability");
const { cardView, placeOf, COMPLETED, SERVED_ACTIONS } = require("./view");
const timersLib = require("./timers");

const { T } = timersLib;
const notifications = require("./notifications");
const lists = require("./lists");
const { createCaseHandlers } = require("./cases");
const { createCampaignHandlers } = require("./campaign");
const { createAppointmentHandlers } = require("./appointment");
const { createRepair } = require("./repair");
const { createSendLimit } = require("./sendLimit");

const BLOOD_GROUPS = Object.freeze(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"]);
// Simple validity: 24 hours, or 2 to 7 days (C2 p.19, Q-SIM-1), or Unlimited (D-20).
const VALIDITY_HOURS = Object.freeze([24, 48, 72, 96, 120, 144, 168]);
const NOTES_MAX = 1000;
const REASON_MAX = 500;

const err = (status, code, extra = {}) => ({ ok: false, status, code, ...extra });
const str = (v) => (v == null ? "" : String(v).trim());
const sameId = (a, b) => a != null && b != null && String(a) === String(b);

function parseValidity(v) {
  if (v == null) return { hours: 24, unlimited: false };
  if (typeof v !== "object") return null;
  if (v.unlimited === true) return { hours: null, unlimited: true };
  const hours = v.hours == null ? 24 : Number(v.hours);
  return VALIDITY_HOURS.includes(hours) ? { hours, unlimited: false } : null;
}

// Effects after which a donor may be able to take new requests again
const DONOR_FREED = new Set(["lock_end", "lift_presumed_rest", "revert_verified_donation"]);

function createRequestLifecycleService({ repo, inApp, push = null, support = null, storage = null, onDonorChange = () => {}, clock = () => new Date() }) {
  // ---------------------------------------------------------------- helpers
  async function resolveLocation(seekerUserId, body) {
    if (body.addressId) {
      const a = await repo.getAddress(body.addressId, seekerUserId);
      return a ? fromAddress(a) : null;
    }
    const l = body.location;
    if (l && typeof l === "object") {
      const loc = { province: str(l.province), city: str(l.city), addressLine: str(l.addressLine) };
      const name = str(body.seekerName);
      const phone = str(body.seekerPhone);
      if (loc.province && loc.city && loc.addressLine && name && phone) {
        return { addressId: null, ...loc, seekerName: name, seekerPhone: phone };
      }
      return null;
    }
    // Default: the seeker's primary address (Q-DISC-3)
    const p = await repo.getPrimaryAddress(seekerUserId);
    return p ? fromAddress(p) : null;
  }
  const fromAddress = (a) => ({
    addressId: a._id,
    province: str(a.province),
    city: str(a.city),
    addressLine: str(a.addressLine),
    coords: a.coords || null,
    seekerName: str(a.fullName),
    seekerPhone: str(a.phone),
  });

  /**
   * One lifecycle event: In-App once per recipient (the durable record), then Push
   * to the matrix's recipients, only when the In-App row was new, so a retry or a
   * second worker never sends a second Push (D-55 C). See notifications.js.
   */
  async function notify(card, event, version, { to = null, inAppOnly = false, vars = null } = {}) {
    if (!inApp) return;
    const name = event === "on_hold" ? (to === "donor" ? "on_hold_unit" : "on_hold_donor_busy") : event;
    const p = notifications.plan(name, { effectTo: to, inAppOnly });
    if (!p) return;
    const donor = await repo.getDonor(card.donorId);
    const userOf = { seeker: card.seekerId, donor: donor ? donor.userId : null };
    // The other party's name, for the In-App list only (UI/UX 25): never in a Push
    // and never someone whose account was just deleted
    const party = event === "account_closed" ? {} : { seeker: donor ? donor.fullName : "", donor: card.seekerName };
    const d = card.lc.deadline || {};
    const texts = { ...vars, by: !sm.isFinal(card.lc) && d.at && d.pausedRemainingMs == null ? d.at : null };
    for (const role of p.inApp) {
      const userId = userOf[role];
      if (!userId) continue;
      const eventKey = `v2:${card._id}:${event}:v${version}`;
      const [title, message] = notifications.cardText(name, role, texts, await repo.getUserLanguage(userId));
      const data = { screen: "RequestCard", engine: "v2", event: name, cardId: String(card._id), params: { cardId: String(card._id) }, role };
      const row = { title, message, data: party[role] ? { ...data, party: party[role] } : data };
      const { created, id } = await inApp.recordOnce({ userId, eventKey, ...row });
      if (!created || !push) continue;
      // Same shape as a stored notification, so the app's inbox can add it live.
      push.emitInApp(userId, { _id: id, userId: String(userId), eventKey, category: "lifecycle", link: "", isRead: false, createdAt: new Date(), ...row, priority: notifications.priorityOf(name, role, p.push.includes(role)), pushCategory: p.category });
      if (p.push.includes(role)) await push.pushTo(userId, { title, message, category: p.category, data });
    }
  }

  async function record(card, type, actor, at, data = {}) {
    await repo.appendEvent({
      requestId: card._id,
      type,
      actorUserId: actor.userId || null,
      actorRole: actor.role,
      at,
      data,
      eventKey: `v2:${card._id}:v${card.lc.version}`,
    });
  }

  /** Every card write carries when its next reminder is due (FD 6.4). */
  const stamp = (lc) => {
    lc.nextReminderAt = timersLib.nextReminderAt(lc);
    return lc;
  };

  /** The caller's role on the card, or null if they are not a participant. */
  async function roleOf(card, userId) {
    if (sameId(card.seekerId, userId)) return "seeker";
    const donor = await repo.getDonorByUserId(userId);
    if (donor && sameId(donor._id, card.donorId)) return "donor";
    return null;
  }

  /**
   * Every donor asked for the Unit of this card, in the order they were asked, for the
   * seeker of a request that takes several candidates per Unit (Simple, single-unit
   * Appointment). Null for one card per Unit (Streak, multi-unit Appointment).
   */
  async function unitDonorsOf(card) {
    if (card.lc.method === "streak" || (card.lc.appt && card.lc.appt.multiUnit)) return null;
    const cards = (await repo.listCardsOfRequest(card.lc.parentRequestId)).filter((c) => sameId(c.lc.unitId, card.lc.unitId));
    const names = new Map((await repo.listDonors(cards.map((c) => c.donorId))).map((x) => [String(x._id), x.fullName || ""]));
    return cards.map((c) => ({
      cardId: String(c._id),
      donorName: names.get(String(c.donorId)) || "",
      stage: c.lc.stage || null,
      holdReasons: c.lc.holdReasons || [],
      final: c.lc.final && c.lc.final.status ? { status: c.lc.final.status } : null,
    }));
  }

  async function view(card, role, now, { inList = false } = {}) {
    const [donor, request, seekerThere] = await Promise.all([
      repo.getDonor(card.donorId),
      repo.getRequest(card.lc.parentRequestId),
      role === "donor" && repo.hasAccount ? repo.hasAccount(card.seekerId) : true,
    ]);
    const v = cardView(card, role, now, { donor, seekerDeleted: !seekerThere });
    v.notes = request && seekerThere ? request.notes || "" : "";
    // RL-77: what the seeker's "Edit notes and location" screen needs (seeker only).
    v.requestEdit =
      role === "seeker" && request
        ? {
            version: request.version || 0,
            addressId: request.location && request.location.addressId ? String(request.location.addressId) : null,
          }
        : null;
    // Needs Attention, the Admin outcome and appeal (G.7, G.8)
    v.case = await cases.partyCaseInfo(card, role, now);
    // Streak: "Unit n of N · campaign", the CD and the campaign status (E, G.5, H)
    v.campaign = card.lc.method === "streak" ? await campaign.cardCampaignInfo(card, request) : null;
    // Appointment: "Unit n of N" on a multi-unit request, and the request to open (I.3)
    if (v.appointment) Object.assign(v.appointment, await appointment.cardAppointmentInfo(card, request));
    // K.1: in Needs Attention the donor is asked to release the requests held behind it
    if (role === "donor" && !v.final && v.stage === "needs_attention") {
      v.heldRequests = (await repo.listOpenCardsOfDonor(card.donorId, card._id)).filter((c) => (c.lc.holdReasons || []).includes("donor_busy")).length;
    }
    // K.3: Find Another Donor is offered on an ended card while its Unit still needs one
    if (role === "seeker" && v.final) {
      const unit = await repo.getUnit(card.lc.unitId);
      v.unitOpen = !!unit && !["filled", "removed"].includes(unit.state);
    }
    if (role === "seeker" && !inList) v.unitDonors = await unitDonorsOf(card);
    return v;
  }

  const sendLimit = createSendLimit({ repo, clock });
  const cases = createCaseHandlers({ repo, storage, onDonorChange, clock, notify, record, applyEffects: (...a) => applyEffects(...a), stamp, roleOf });
  const campaign = createCampaignHandlers({
    repo,
    clock,
    notify,
    record,
    changeCard: (...a) => changeCard(...a),
    stamp,
    inApp,
    push,
    view: (...a) => view(...a),
    settleNewCard: (...a) => settleNewCard(...a),
    resolveLocation: (...a) => resolveLocation(...a),
    sendLimit,
    BLOOD_GROUPS,
  });
  const appointment = createAppointmentHandlers({
    repo,
    clock,
    notify,
    record,
    changeCard: (...a) => changeCard(...a),
    stamp,
    view: (...a) => view(...a),
    settleNewCard: (...a) => settleNewCard(...a),
    resolveLocation: (...a) => resolveLocation(...a),
    settleCard: (...a) => settleCard(...a),
    sendLimit,
    BLOOD_GROUPS,
  });
  const repair = createRepair({ repo, clock, applyEffects: (...a) => applyEffects(...a), changeCard: (...a) => changeCard(...a) });
  /** Every change to a Streak card is reported to its campaign (offer, freeze, final status). */
  const afterCardChange = async (saved, now) => {
    if (saved && saved.lc && saved.lc.method === "streak") await campaign.onCardChanged(saved, now);
  };

  // ---------------------------------------------------------------- create (T-01)
  async function createSimpleRequest({ seekerUserId, body = {} }) {
    const now = clock();
    // Streak: one Parent Campaign with 2 to 20 Units (FD 11). Appointment: a set date (FD 10).
    if (body.method === "streak") return campaign.createStreakRequest({ seekerUserId, body });
    if (body.method === "appointment") return appointment.createAppointmentRequest({ seekerUserId, body });
    if (body.method != null && body.method !== "simple") return err(400, "METHOD_NOT_AVAILABLE");
    // Non-cooperation restriction: a restricted seeker holds at most one active Simple request (FD 13)
    const restriction = await repo.activeRestriction(seekerUserId, "seeker", now);
    if (restriction) {
      const open = new Set((await repo.listOpenCardsOfSeeker(seekerUserId)).map((c) => String(c.lc.parentRequestId)));
      if (open.size >= 1) return err(403, "SEEKER_RESTRICTED", { until: restriction.until });
    }
    const bloodGroup = str(body.bloodGroup).toUpperCase();
    if (!BLOOD_GROUPS.includes(bloodGroup)) return err(400, "INVALID_BLOOD_GROUP");
    const validity = parseValidity(body.validity);
    if (!validity) return err(400, "INVALID_VALIDITY");
    const notes = str(body.notes);
    if (notes.length > NOTES_MAX) return err(400, "NOTES_TOO_LONG");
    if (!body.donorId) return err(400, "DONOR_REQUIRED");

    const verdict = await requestability.check(repo, { seekerUserId, donorId: body.donorId, now });
    if (!verdict.ok) return verdict;
    const loc = await resolveLocation(seekerUserId, body);
    if (!loc) return err(400, "ADDRESS_REQUIRED", { requiresAddress: true });

    const quota = await sendLimit.reserve(seekerUserId, 1);
    if (!quota.ok) return quota;
    try {
      const request = await repo.createRequest({
        seekerId: seekerUserId,
        method: "simple",
        bloodGroup,
        location: { addressId: loc.addressId, ...placeOf(loc) },
        seekerName: loc.seekerName,
        seekerPhone: loc.seekerPhone,
        notes,
        validity: validity.unlimited ? { hours: null, unlimited: true } : validity,
        unitsTotal: 1,
      });
      // Every new Simple Request has its own Unit (D-18 A, D-19)
      const unit = await repo.createUnit({ requestId: request._id, index: 0 });
      const lc = stamp(sm.newSimpleCard({ parentRequestId: request._id, unitId: unit._id, validity, now }));
      let card;
      try {
        card = await repo.createCard({
          seekerId: seekerUserId,
          donorId: body.donorId,
          requestedBloodType: bloodGroup,
          seekerName: loc.seekerName,
          seekerPhone: loc.seekerPhone,
          seekerLocation: placeOf(loc),
          lc,
        });
      } catch (e) {
        // A concurrent send for the same pair won (D-3)
        if (e && e.code === 11000) return err(409, "ALREADY_REQUESTED");
        throw e;
      }
      quota.sent();
      await repo.addUnitAttempt(unit._id, card._id);
      await record(card, "v2_created", { userId: seekerUserId, role: "seeker" }, now, { method: "simple", validity });
      await notify(card, "request_received", 0);
      card = await settleNewCard(card, now);
      return { ok: true, status: 201, request: { id: String(request._id), unitId: String(unit._id) }, card: await view(card, "seeker", now) };
    } finally {
      await quota.done();
    }
  }

  // ---------------------------------------------------------------- edit (RL-77)
  // Only the notes and the location can change; the blood group never does (Q-DISC-4).
  async function editRequest({ seekerUserId, requestId, body = {} }) {
    const now = clock();
    const request = await repo.getRequest(requestId);
    if (!request || !sameId(request.seekerId, seekerUserId)) return err(404, "NOT_FOUND");
    const editable = new Set(["notes", "addressId", "location", "seekerName", "seekerPhone", "version"]);
    const extra = Object.keys(body).filter((k) => !editable.has(k));
    if (extra.length) return err(400, "FIELD_NOT_EDITABLE", { fields: extra });
    if (body.version != null && Number(body.version) !== (request.version || 0)) return err(409, "REQUEST_CHANGED");

    const cards = await repo.listCardsOfRequest(request._id);
    if (!cards.some((c) => !sm.isFinal(c.lc))) return err(409, "REQUEST_CHANGED");

    const set = {};
    if (body.notes !== undefined) {
      const notes = str(body.notes);
      if (notes.length > NOTES_MAX) return err(400, "NOTES_TOO_LONG");
      set.notes = notes;
    }
    let seekerLocation = null;
    if (body.addressId !== undefined || body.location !== undefined) {
      const loc = await resolveLocation(seekerUserId, body);
      if (!loc) return err(400, "ADDRESS_REQUIRED", { requiresAddress: true });
      set.location = { addressId: loc.addressId, ...placeOf(loc) };
      seekerLocation = placeOf(loc);
    }
    if (!Object.keys(set).length) return err(400, "NOTHING_TO_EDIT");

    const updated = await repo.casRequest(request._id, request.version || 0, set);
    if (!updated) return err(409, "REQUEST_CHANGED");
    if (seekerLocation) await repo.setOpenCardsLocation(request._id, seekerLocation);
    await repo.appendEvent({
      requestId: cards[0]._id,
      type: "v2_request_edited",
      actorUserId: seekerUserId,
      actorRole: "seeker",
      at: now,
      data: { requestId: String(request._id), fields: Object.keys(set) },
      eventKey: `v2req:${request._id}:v${updated.version}`,
    });
    return { ok: true, status: 200, request: { id: String(updated._id), notes: updated.notes, location: updated.location, version: updated.version } };
  }

  // ---------------------------------------------------------------- read
  async function getCard({ userId, cardId }) {
    const card = await repo.getCard(cardId);
    if (!card) return err(404, "NOT_FOUND");
    const role = await roleOf(card, userId);
    if (!role) return err(404, "NOT_FOUND");
    const settled = await settleCard(card, clock());
    return { ok: true, status: 200, card: await view(settled.card, role, clock()) };
  }

  /**
   * "Hide from My List" (owner decision D-3): removes a finished request from the
   * caller's own History. The record, the other person's list, Admin pages and the
   * timeline are untouched. `cardId` may also be the id of the caller's own campaign.
   */
  async function hideFromMyList({ userId, cardId }) {
    const now = clock();
    const card = await repo.getCard(cardId);
    let role = card ? await roleOf(card, userId) : null;
    if (card && !role) return err(404, "NOT_FOUND");
    if (card) {
      if (!sm.isFinal(card.lc)) return err(409, "REQUEST_STILL_ACTIVE");
      await repo.hideCard(card._id, role, now);
    } else {
      const request = await repo.getRequest(cardId);
      if (!request || !request.campaign || !sameId(request.seekerId, userId)) return err(404, "NOT_FOUND");
      if (!request.campaign.finalAt) return err(409, "REQUEST_STILL_ACTIVE");
      role = "seeker";
      await repo.hideCampaign(request._id, now);
    }
    await repo.appendEvent({ requestId: cardId, type: "hidden_from_list", actorUserId: userId, actorRole: role, at: now, data: {}, eventKey: `hide:${cardId}:${role}` });
    return { ok: true, status: 200, hidden: true };
  }

  /** The seeker's star rating of the donor after a completed donation: optional, once per card. */
  async function rateDonor({ userId, cardId, stars }) {
    const now = clock();
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) return err(400, "INVALID_RATING");
    const card = await repo.getCard(cardId);
    if (!card || !sameId(card.seekerId, userId)) return err(404, "NOT_FOUND");
    if (!COMPLETED.includes(card.lc.final && card.lc.final.status)) return err(409, "NOT_COMPLETED");
    if (!(await repo.rateCard(card._id, stars))) return err(409, "ALREADY_RATED");
    await repo.addDonorRating(card.donorId, stars);
    await repo.appendEvent({ requestId: card._id, type: "v2_donor_rated", actorUserId: userId, actorRole: "seeker", at: now, data: { stars }, eventKey: `rate:${card._id}` });
    return { ok: true, status: 200, card: await view(await repo.getCard(cardId), "seeker", now) };
  }

  // ---------------------------------------------------------------- deadlines, on time
  /**
   * Writes every deadline outcome already due on this card, and on its campaign,
   * before the card is read or acted on. The worker does the same once a minute;
   * this makes the exact deadline decide, not the worker's next pass. Both use the
   * same triggers and compare-and-set, so an outcome is written once.
   * Returns the live card and whether a deadline changed what can be done on it.
   */
  async function settleCard(card, now) {
    let live = card;
    let expired = false;
    if (sm.isFinal(live.lc)) return { card: live, expired };
    if (live.lc.method === "streak" && (await campaign.settleCampaign(live.lc.parentRequestId, now))) {
      const after = (await repo.getCard(card._id)) || live;
      if ((after.lc.version || 0) !== (live.lc.version || 0)) expired = true;
      live = after;
    }
    for (let i = 0; i < 4; i += 1) {
      const trigger = sm.dueTrigger(live.lc, now);
      if (!trigger) break;
      if (!sm.OPENING_TRIGGERS.has(trigger)) expired = true;
      await runDueTrigger(card._id); // a lost race means another run already wrote it
      live = (await repo.getCard(card._id)) || live;
    }
    return { card: live, expired };
  }

  // ---------------------------------------------------------------- other cards
  // Changes the engine makes to OTHER cards because of one card's transition (holds,
  // reactivation, system endings). Each is its own compare-and-set; on a conflict
  // the card is re-read and the change re-applied, up to 3 times. A card that has
  // meanwhile become final or committed is left alone (first final event wins).
  async function changeCard(cardId, apply, type, now) {
    for (let i = 0; i < 3; i += 1) {
      const card = await repo.getCard(cardId);
      if (!card || sm.isFinal(card.lc)) return null;
      const r = apply(card.lc);
      if (!r.ok || r.lc === card.lc) return null;
      const saved = await repo.casCard(card._id, card.lc.version || 0, stamp(r.lc));
      if (!saved) continue;
      await record(saved, type, { role: "system" }, now, {
        holdReasons: saved.lc.holdReasons,
        final: saved.lc.final && saved.lc.final.status,
      });
      for (const e of r.effects) if (e.kind === "notify") await notify(saved, e.event, saved.lc.version, { to: e.to, vars: e.vars || null });
      await afterCardChange(saved, now);
      return saved;
    }
    return null;
  }

  /**
   * A new card may have been sent in the same moment as the donor chose another seeker,
   * or another donor took the Unit. It then takes the hold (or the ending) it would have
   * had if it had been sent a moment earlier (D-18 B, D-22).
   */
  async function settleNewCard(card, now) {
    const free = async (reason) => {
      if (reason === "donor_busy") {
        const donor = await repo.getDonor(card.donorId);
        return !donor || !donor.commitmentCardId;
      }
      const unit = await repo.getUnit(card.lc.unitId);
      return !unit || unit.state === "open";
    };
    let live = card;
    for (const reason of ["donor_busy", "unit_being_arranged"]) {
      if ((live.lc.holdReasons || []).includes(reason) || (await free(reason))) continue;
      const unit = reason === "unit_being_arranged" ? await repo.getUnit(card.lc.unitId) : null;
      if (unit && unit.state === "filled") {
        live = (await changeCard(card._id, (lc) => sm.endBySystem(lc, "unit_filled", now), "v2_end_unit_filled", now)) || live;
        break;
      }
      live = (await changeCard(card._id, (lc) => sm.addHold(lc, reason, now), `v2_hold_${reason}`, now)) || live;
      // The commitment may have ended meanwhile, with nothing left to clear this hold
      if (await free(reason)) live = (await changeCard(card._id, (lc) => sm.clearHold(lc, reason, now), `v2_resume_${reason}`, now)) || live;
    }
    return live;
  }

  const holdAll = async (cards, reason, now) => {
    for (const c of cards) await changeCard(c._id, (lc) => sm.addHold(lc, reason, now), `v2_hold_${reason}`, now);
  };
  const clearAll = async (cards, reason, now) => {
    for (const c of cards) {
      if ((c.lc.holdReasons || []).includes(reason)) await changeCard(c._id, (lc) => sm.clearHold(lc, reason, now), `v2_resume_${reason}`, now);
    }
  };
  const endAll = async (cards, status, now) => {
    for (const c of cards) await changeCard(c._id, (lc) => sm.endBySystem(lc, status, now), `v2_end_${status}`, now);
  };

  /** Applies the side effects of a saved transition (FD 7, 8, 9). Returns app hints. */
  async function applyEffects(saved, effects, now) {
    const hints = [];
    const donorId = saved.donorId;
    const unitId = saved.lc.unitId;
    for (const e of effects) {
      switch (e.kind) {
        case "notify":
          await notify(saved, e.event, saved.lc.version, { to: e.to, inAppOnly: !!e.inAppOnly });
          break;
        case "offer_find_another":
          hints.push("find_another_donor");
          break;
        case "open_add_another_donor": // Find More Donors in the decision window
          hints.push("add_another_donor");
          break;
        case "hold_donor_other_cards": // Donor Busy on the donor's other open cards (T-09)
          await holdAll(await repo.listOpenCardsOfDonor(donorId, saved._id), e.reason, now);
          break;
        case "hold_unit_candidates": // Unit Being Arranged on the Unit's other candidates (T-10)
          await holdAll(await repo.listOpenCardsOfUnit(unitId, saved._id), e.reason, now);
          break;
        case "lock_end": // the commitment ends: Lock and the Unit claim are released
          // The Unit first: while the Lock is there, an interrupted run can be finished (repair.js)
          await repo.releaseUnit(unitId, saved._id);
          await repo.releaseLock(donorId, saved._id);
          break;
        case "reactivate_holds": // T-11: holds caused by this commitment clear
          await clearAll(await repo.listOpenCardsOfDonor(donorId, saved._id), "donor_busy", now);
          await clearAll(await repo.listOpenCardsOfUnit(unitId, saved._id), "unit_being_arranged", now);
          break;
        case "end_donor_held_cards": {
          // Mark as Complete: the donor's held cards end as Donor Donated Elsewhere (T-13)
          const held = (await repo.listOpenCardsOfDonor(donorId, saved._id)).filter((c) => (c.lc.holdReasons || []).includes("donor_busy"));
          await endAll(held, e.status, now);
          break;
        }
        case "end_unit_candidates": // the Unit's other open cards end as Unit Filled (T-13)
          await endAll(await repo.listOpenCardsOfUnit(unitId, saved._id), e.status, now);
          break;
        case "unit_filled":
          await repo.fillUnit(unitId, saved._id, now);
          break;
        case "eligibility_90d": {
          // 90 days Not Eligible from the donation (D-24, RL-35)
          const from = new Date(e.from || now);
          await repo.setDonorEligibility(donorId, from, new Date(from.getTime() + T.NOT_ELIGIBLE));
          await repo.logDonation(donorId, saved._id, from);
          break;
        }
        case "prompt_donor_release": // Needs Attention: the donor is asked to release held cards
          await notify(saved, "release_prompt", saved.lc.version);
          break;
        case "open_case": // T-30, T-31: an Admin case opens (FD 13)
          await cases.openCase(saved, e.reason, now);
          break;
        case "case_statement": // a Needs Attention statement reached the case
          await cases.touch(saved, now);
          break;
        case "presumed_not_eligible": {
          // Closed - Unverified: presumed Not Eligible for 90 days from Donation Started (T-32)
          const from = new Date(e.from || now);
          await repo.setPresumedRest(donorId, saved._id, from, new Date(from.getTime() + T.NOT_ELIGIBLE));
          break;
        }
        case "revert_verified_donation": // an appeal changed Completed (Admin-verified)
          await repo.revertDonation(donorId, saved._id, now);
          break;
        case "lift_presumed_rest": // an appeal changed Closed - Unverified
          await repo.liftPresumedRest(donorId, saved._id, now);
          break;
        case "unit_fill_if_open": // an appeal changed the outcome to Completed (Admin-verified)
          await repo.fillUnitIfOpen(unitId, saved._id, now);
          break;
        default:
          // lock_start is claimed before the card is written; unit_reopen is part of
          // lock_end; rejection_block is derived from the Rejected card itself.
          // reveal_contact is written with the card itself (contactRevealedAt).
          break;
      }
    }
    // The donor may be requestable again: their availability alerts are checked (D-61)
    if (effects.some((e) => DONOR_FREED.has(e.kind))) onDonorChange(donorId);
    return hints;
  }

  // ---------------------------------------------------------------- actions
  async function act({ userId, cardId, action, body = {} }) {
    const now = clock();
    if (!SERVED_ACTIONS.has(action)) return err(404, "UNKNOWN_ACTION");
    let card = await repo.getCard(cardId);
    if (!card) return err(404, "NOT_FOUND");
    const role = await roleOf(card, userId);
    if (!role) return err(404, "NOT_FOUND");
    const changed = async (extra = {}) => err(409, "REQUEST_CHANGED", { card: await view(await repo.getCard(cardId), role, clock()), ...extra });

    // Stale taps: a version the client saw that is no longer current is refused (Q-SYS-1)
    if (body.version != null && Number(body.version) !== (card.lc.version || 0)) return changed();
    // A deadline or cutoff reached before this tap decides first (FD 4.3, FD 6)
    const settled = await settleCard(card, now);
    if (settled.expired) return changed();
    card = settled.card;
    const reason = str(body.reason).slice(0, REASON_MAX) || null;
    if (action === "accept") {
      // A suspended donor can't accept
      const donor = await repo.getDonor(card.donorId);
      if (!donor || donor.isSuspended) return err(403, "DONOR_SUSPENDED");
    }

    const result = sm.applyAction(card.lc, role, action, now, { reason, details: str(body.details).slice(0, 2000) });
    if (!result.ok) {
      if (result.code === "REQUEST_CHANGED") return changed();
      return { ...result, card: await view(card, role, now) };
    }

    // An action that changes nothing on the card (Find More Donors) only answers.
    if (result.lc === card.lc) {
      return { ok: true, status: 200, card: await view(card, role, now), next: await applyEffects(card, result.effects, now) };
    }

    // Choose the Seeker: claim the Commitment Lock, then the Unit, before the card
    // moves (D-22, D-18 B). A failed claim undoes the earlier one.
    const undo = [];
    if (result.effects.some((e) => e.kind === "lock_start")) {
      if (!(await repo.claimLock(card.donorId, card._id))) return changed({ reason: "DONOR_COMMITTED" });
      undo.push(() => repo.releaseLock(card.donorId, card._id));
      if (!(await repo.claimUnit(card.lc.unitId, card._id))) {
        for (const u of undo) await u();
        return changed({ reason: "UNIT_BEING_ARRANGED" });
      }
      undo.push(() => repo.releaseUnit(card.lc.unitId, card._id));
    }

    const next = result.lc;
    if (next.final && next.final.status) next.final.byUserId = userId;
    // Mark as Complete: the card remembers when the donor's 90 days end (Q-NOT-21)
    if (result.effects.some((e) => e.kind === "eligibility_90d")) next.eligibleAgainAt = new Date(now.getTime() + T.NOT_ELIGIBLE);
    stamp(next);
    // Confirm Arrangement reveals contact details in the same write (Q-DISC-2, T-20)
    const extraSet = result.effects.some((e) => e.kind === "reveal_contact") ? { contactRevealedAt: now } : {};
    const saved = await repo.casCard(card._id, card.lc.version || 0, next, extraSet);
    if (!saved) {
      // Another change was recorded first: the first event wins (D-42)
      for (const u of undo.reverse()) await u();
      return changed();
    }

    await record(saved, `v2_${action}`, { userId, role }, now, {
      from: card.lc.stage,
      to: saved.lc.stage,
      final: saved.lc.final && saved.lc.final.status,
      reason,
    });
    const hints = await applyEffects(saved, result.effects, now);
    await afterCardChange(saved, now);
    const latest = saved.lc.method === "streak" ? (await repo.getCard(saved._id)) || saved : saved;
    return { ok: true, status: 200, card: await view(latest, role, now), next: hints };
  }

  // ---------------------------------------------------------------- system triggers
  /**
   * Runs the trigger due on this card now (deadlines, check-ins; FD 6), if any.
   * Used by the worker (Step 6). A card changed in the meantime is left to the next
   * pass: the compare-and-set makes a duplicate run change nothing.
   */
  async function runDueTrigger(cardId) {
    const now = clock();
    const card = await repo.getCard(cardId);
    if (!card) return { ok: false, code: "NOT_FOUND" };
    const trigger = sm.dueTrigger(card.lc, now);
    if (!trigger) return { ok: true, trigger: null };
    const result = sm.applyTrigger(card.lc, trigger, now);
    if (!result.ok) return result;
    const saved = await repo.casCard(card._id, card.lc.version || 0, stamp(result.lc));
    if (!saved) return { ok: false, code: "REQUEST_CHANGED" };
    await record(saved, `v2_${trigger}`, { role: "system" }, now, {
      from: card.lc.stage,
      to: saved.lc.stage,
      final: saved.lc.final && saved.lc.final.status,
    });
    await applyEffects(saved, result.effects, now);
    await afterCardChange(saved, now);
    return { ok: true, trigger, card: saved };
  }

  /**
   * Sends the reminders due on this card (FD 6.4): each once per deadline value,
   * In-App and Push to the person addressed. Reminders never change a state, so the
   * card's version stays the same.
   */
  async function sendDueReminders(cardId) {
    const now = clock();
    const card = await repo.getCard(cardId);
    if (!card) return 0;
    const lc = card.lc;
    const sent = lc.reminders || {};
    const final = !!(lc.final && lc.final.status);
    const end = !final && lc.deadline && lc.deadline.at ? new Date(lc.deadline.at).getTime() : null;
    const due = timersLib
      .remindersFor(lc)
      .filter((r) => !sent[r.key] && new Date(r.at).getTime() <= now.getTime() && (end == null || new Date(r.at).getTime() < end));
    for (const r of due) {
      const [event, value] = r.key.split(":");
      await notify(card, event, value, { to: r.to && r.to.length === 1 ? r.to[0] : null });
    }
    const after = { ...lc, reminders: { ...sent, ...Object.fromEntries(due.map((r) => [r.key, now])) } };
    await repo.markReminders(card._id, lc.version || 0, due.map((r) => r.key), now, timersLib.nextReminderAt(after));
    return due.length;
  }

  // ---------------------------------------------------------------- lists and Home (Step 8)
  // One item per request (N-6): a seeker's Streak campaign is one item, built by the
  // campaign; every other item is a card. All lists, chips and counts use these items.
  const LIST_CAP = 300;
  async function viewsFor(userId, role) {
    const now = clock();
    let cards = [];
    let campaigns = [];
    if (role === "donor") {
      const donor = await repo.getDonorByUserId(userId);
      if (!donor) return [];
      cards = await repo.listCardsOfDonor(donor._id, LIST_CAP);
    } else {
      cards = await repo.listCardsOfSeeker(userId, LIST_CAP);
      campaigns = await campaign.campaignItems(userId, now, LIST_CAP);
    }
    // Deadlines already reached are written first, so no list offers an action that
    // the server would refuse
    const parents = new Set(cards.filter((c) => c.lc.method === "streak" && !sm.isFinal(c.lc)).map((c) => String(c.lc.parentRequestId)));
    const moved = new Set();
    for (const id of parents) if (await campaign.settleCampaign(id, now)) moved.add(id);
    const live = [];
    for (const c of cards) {
      if (sm.isFinal(c.lc)) live.push(c);
      else if (moved.has(String(c.lc.parentRequestId))) live.push((await settleCard((await repo.getCard(c._id)) || c, now)).card);
      else live.push(sm.dueTrigger(c.lc, now) ? (await settleCard(c, now)).card : c);
    }
    const items = await Promise.all(live.map(async (c) => ({ ...(await view(c, role, now, { inList: true })), kind: "card" })));
    if (role === "donor" && items.some((v) => !v.final && v.stage === "needs_attention")) {
      for (const v of items) if (!v.final && v.holdReasons.includes("donor_busy")) v.releasePrompt = true;
    }
    return [...items, ...campaigns];
  }

  /**
   * The donor's eligibility strip (G.1, E): eligible or resting, the Availability
   * switch, committed or not, and a non-cooperation restriction. Null for seekers.
   */
  async function eligibilityOf(userId, role) {
    if (role !== "donor") return null;
    const donor = await repo.getDonorByUserId(userId);
    if (!donor) return null;
    const now = clock();
    const future = (d) => !!d && new Date(d).getTime() > now.getTime();
    const { availabilitySwitchOf } = require("../../utils/availabilitySwitch");
    return {
      eligible: !future(donor.nextAvailableDate),
      restingUntil: future(donor.nextAvailableDate) ? new Date(donor.nextAvailableDate).toISOString() : null,
      lastDonationDate: donor.lastDonationDate ? new Date(donor.lastDonationDate).toISOString() : null,
      available: availabilitySwitchOf(donor, now),
      committed: !!donor.commitmentCardId,
      restrictedUntil: future(donor.requestRestrictedUntil) ? new Date(donor.requestRestrictedUntil).toISOString() : null,
    };
  }

  /** GET /cards: Requests Active / History with chips, filter and sort (G, N-3, N-4). */
  async function listCards({ userId, query = {} }) {
    const q = lists.parseListQuery(query);
    const views = await viewsFor(userId, q.role);
    return { ok: true, status: 200, ...lists.listPage(views, q, clock()), eligibility: await eligibilityOf(userId, q.role) };
  }

  /** GET /home: the dock and sheet for one role (F, N-1, N-6). */
  async function home({ userId, role }) {
    const r = role === "donor" ? "donor" : "seeker";
    const views = await viewsFor(userId, r);
    return { ok: true, status: 200, ...lists.homeSummary(views, r), eligibility: await eligibilityOf(userId, r) };
  }

  /**
   * Account deletion (FD 8, Q-LOCK-6, RL-51). Refused while the user is committed,
   * as a donor (Commitment Lock) or as the seeker of a card from Choose the Seeker
   * to its final outcome. Otherwise every open card of the user ends as Account
   * Closed and the other party is notified (T-41). Returns { ok } or a refusal with
   * the committed card's id, so the app can link to it (K.4).
   * `donorOnly`: only the donor profile is deleted; the user's own requests stay.
   */
  async function closeAccount({ userId, donorOnly = false }) {
    const now = clock();
    const donor = await repo.getDonorByUserId(userId);
    const asSeeker = donorOnly ? [] : await repo.listOpenCardsOfSeeker(userId);
    const asDonor = donor ? await repo.listOpenCardsOfDonor(donor._id, null) : [];
    const committed =
      (donor && donor.commitmentCardId && String(donor.commitmentCardId)) ||
      (asSeeker.find((c) => sm.isCommitted(c.lc)) || asDonor.find((c) => sm.isCommitted(c.lc)) || {})._id;
    if (committed) return err(409, "ACCOUNT_COMMITTED", { cardId: String(committed) });
    const campaigns = donorOnly ? null : await campaign.closeCampaignsOfAccount(userId, now);
    const ended = [];
    for (const c of [...asSeeker, ...asDonor]) {
      const other = asSeeker.includes(c) ? "donor" : "seeker";
      const saved = await changeCard(c._id, (lc) => sm.endBySystem(lc, "account_closed", now, other), "v2_end_account_closed", now);
      if (saved) ended.push(String(saved._id));
    }
    if (campaigns) await campaigns.finish();
    // Other people's notifications keep no name of a person whose account is gone
    await repo.forgetPartyName({ seekerUserId: donorOnly ? null : userId, donorId: donor ? donor._id : null });
    return { ok: true, status: 200, ended };
  }

  // ---------------------------------------------------------------- Report a Problem (Step 9)
  const PROBLEM_MAX = 2000;
  /**
   * Report a Problem (RL-95, Q-BTN-5 to 7): from Accepted onward, either party files
   * a Support Inbox ticket linked to the card. The card never changes; the report is
   * kept in the card's history.
   */
  async function reportProblem({ userId, userName, cardId, body = {} }) {
    const now = clock();
    const card = await repo.getCard(cardId);
    if (!card) return err(404, "NOT_FOUND");
    const role = await roleOf(card, userId);
    if (!role) return err(404, "NOT_FOUND");
    if (!card.lc.acceptedAt) return err(409, "REPORT_NOT_AVAILABLE");
    const text = str(body.text);
    if (!text) return err(400, "TEXT_REQUIRED");
    if (text.length > PROBLEM_MAX) return err(400, "TEXT_TOO_LONG");
    if (!support) return err(503, "SUPPORT_UNAVAILABLE");
    const finalStatus = card.lc.final && card.lc.final.status;
    const { ticketId } = await support.fileTicket({ userId, userName, cardId: card._id, role, stage: card.lc.stage, finalStatus, text, now });
    await repo.appendEvent({
      requestId: card._id,
      type: "v2_problem_report",
      actorUserId: userId,
      actorRole: role,
      at: now,
      data: { ticketId, stage: card.lc.stage, final: finalStatus || null },
      eventKey: `v2:${card._id}:problem:${ticketId}`,
    });
    return { ok: true, status: 201, ticketId };
  }

  /** Release All (FD 7): the donor releases every card held as Donor Busy. */
  async function releaseAll({ userId, body = {} }) {
    const donor = await repo.getDonorByUserId(userId);
    if (!donor) return err(404, "NOT_FOUND");
    const held = (await repo.listOpenCardsOfDonor(donor._id, null)).filter((c) => (c.lc.holdReasons || []).includes("donor_busy"));
    const released = [];
    for (const c of held) {
      const r = await act({ userId, cardId: c._id, action: "release", body: { reason: body.reason } });
      if (r.ok) released.push(String(c._id));
    }
    return { ok: true, status: 200, released };
  }

  // ---------------------------------------------------------------- Add / Find Another Donor
  // A new candidate card on the SAME Unit (D-19; RL-04, RL-21). Used for "Add Another
  // Donor for This Unit" and "Find Another Donor" after a card ends. If another
  // candidate is already past Choose, the new card starts On Hold (Unit Being Arranged).
  async function addDonor({ seekerUserId, requestId, body = {} }) {
    const now = clock();
    const request = await repo.getRequest(requestId);
    if (!request || !sameId(request.seekerId, seekerUserId)) return err(404, "NOT_FOUND");
    // Appointment: same Unit, with the 6h block before the cutoff (Q-APT-3, Q-APT-6)
    if (request.method === "appointment") return appointment.addAppointmentDonor({ seekerUserId, requestId, body });
    if (request.method !== "simple") return err(400, "METHOD_NOT_AVAILABLE");
    if (!body.donorId) return err(400, "DONOR_REQUIRED");
    const cards = await repo.listCardsOfRequest(request._id);
    const unitId = cards.length ? cards[0].lc.unitId : null;
    const unit = unitId ? await repo.getUnit(unitId) : null;
    if (!unit || unit.state === "filled" || unit.state === "removed") return err(409, "UNIT_CLOSED");

    const verdict = await requestability.check(repo, { seekerUserId, donorId: body.donorId, now });
    if (!verdict.ok) return verdict;

    const quota = await sendLimit.reserve(seekerUserId, 1);
    if (!quota.ok) return quota;
    try {
      let lc = sm.newSimpleCard({ parentRequestId: request._id, unitId: unit._id, validity: request.validity || {}, now });
      if (unit.state === "in_progress") lc = sm.addHold(lc, "unit_being_arranged", now).lc;
      stamp(lc);
      let card;
      try {
        card = await repo.createCard({
          seekerId: seekerUserId,
          donorId: body.donorId,
          requestedBloodType: request.bloodGroup,
          seekerName: request.seekerName,
          seekerPhone: request.seekerPhone,
          seekerLocation: placeOf(request.location),
          lc,
        });
      } catch (e) {
        if (e && e.code === 11000) return err(409, "ALREADY_REQUESTED");
        throw e;
      }
      quota.sent();
      await repo.addUnitAttempt(unit._id, card._id);
      await record(card, "v2_created", { userId: seekerUserId, role: "seeker" }, now, { method: "simple", addedToUnit: String(unit._id) });
      await notify(card, "request_received", card.lc.version);
      card = await settleNewCard(card, now);
      return { ok: true, status: 201, card: await view(card, "seeker", now) };
    } finally {
      await quota.done();
    }
  }

  // ---------------------------------------------------------------- donor contact limit
  /**
   * How many donors this user can still contact this hour, and when places free up.
   * `donors`: how many they want to ask now, for the time when all of them can be asked.
   */
  async function getSendLimit({ userId, donors = 1 }) {
    const wanted = Math.min(Math.max(parseInt(donors, 10) || 1, 1), 1000);
    return { ok: true, status: 200, sendLimit: await sendLimit.status(userId, wanted) };
  }

  /** Tells users who were refused by the limit that they can send again. Returns how many. */
  async function notifySendLimitOpen() {
    let told = 0;
    for (const n of await repo.listDueSendNotices(clock(), 100)) {
      if (!(await repo.clearSendNotice(n.userId, n.notifyAt))) continue; // another server took it
      if (!inApp || !(await sendLimit.status(n.userId)).remaining) continue;
      const [title, message] = notifications.limitText(await repo.getUserLanguage(n.userId));
      const link = "/(tabs)/requests";
      const data = { engine: "v2", event: "send_limit_open", link, role: "seeker" };
      const eventKey = `v2limit:${n.userId}:${new Date(n.notifyAt).getTime()}`;
      const { created, id } = await inApp.recordOnce({ userId: n.userId, eventKey, title, message, data, link });
      if (!created) continue;
      told += 1;
      if (!push) continue;
      push.emitInApp(n.userId, { _id: id, userId: String(n.userId), eventKey, category: "lifecycle", link, isRead: false, createdAt: new Date(), title, message, data, priority: "normal", pushCategory: "requests" });
      await push.pushTo(n.userId, { title, message, category: "requests", data });
    }
    return told;
  }

  return {
    createSimpleRequest,
    editRequest,
    getCard,
    hideFromMyList,
    rateDonor,
    act,
    releaseAll,
    addDonor,
    getSendLimit,
    notifySendLimitOpen,
    runDueTrigger,
    sendDueReminders,
    listCards,
    home,
    closeAccount,
    reportProblem,
    // Streak Parent Campaign (FD 11)
    createStreakRequest: campaign.createStreakRequest,
    getCampaign: campaign.getCampaign,
    campaignAction: campaign.campaignAction,
    findAnotherDonor: campaign.findAnotherDonor,
    suggestDonors: campaign.suggestDonors,
    runCampaignTrigger: campaign.runCampaignTrigger,
    // Appointment Request (FD 10)
    getAppointment: appointment.getAppointment,
    changeAppointmentDate: appointment.changeDate,
    findAppointmentDonor: (args) => appointment.addAppointmentDonor(args),
    // Tests drive the effect runner directly for transitions served in later steps.
    // Admin cases, appeals, evidence and restrictions (FD 12, 13)
    ...cases,
    repairInterrupted: repair.repairInterrupted,
    __applyEffectsForTest: (saved, effects) => applyEffects(saved, effects, clock()),
  };
}

module.exports = { createRequestLifecycleService, BLOOD_GROUPS, VALIDITY_HOURS };
