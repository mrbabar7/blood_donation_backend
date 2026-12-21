// The new Request Lifecycle service (engine "v2", Phase 1). It loads a card, runs the
// pure state machine (stateMachine.js), writes the result with a compare-and-set on
// lc.version, records history and notifies. Everything it touches goes through
// `repo` (repo.js in production, an in-memory fake in tests) and `clock`.
//
// Step 3 serves: create a Simple request, edit notes and location, read a card,
// and the actions Accept, Can't Help Now and Cancel Request.
const sm = require("./stateMachine");
const requestability = require("./requestability");
const { cardView, SERVED_ACTIONS } = require("./view");
const { T } = require("./timers");

const BLOOD_GROUPS = Object.freeze(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"]);
// Simple validity: 24 hours, or 2 to 7 days (C2 p.19, Q-SIM-1), or Unlimited (D-20).
const VALIDITY_HOURS = Object.freeze([24, 48, 72, 96, 120, 144, 168]);
const NOTES_MAX = 1000;
const REASON_MAX = 500;

// In-App text of the events served so far. Step 7 replaces this with the full
// notification matrix (FD 14.3) and adds Push.
const MESSAGES = {
  request_received: { to: "donor", title: "New blood request", message: (c) => `${c.seekerName || "A seeker"} needs ${c.requestedBloodType} blood.` },
  accepted: { to: "seeker", title: "Request accepted", message: () => "A donor accepted your request." },
  rejected: { to: "seeker", title: "Donor can't help now", message: () => "The donor can't help now. You can find another donor." },
  withdrawn: { to: "seeker", title: "Donor withdrew", message: () => "The donor can no longer help. You can find another donor." },
  cancelled_by_seeker: { to: "donor", title: "Request cancelled", message: () => "The seeker cancelled this request." },
  seeker_selected: { to: "seeker", title: "The donor chose you", message: () => "The donor chose you. Please confirm the arrangement within 12 hours." },
  selection_cancelled: { to: "seeker", title: "Selection cancelled", message: () => "The donor cancelled the selection. The request is back to Accepted." },
  ended_by_seeker: { to: "donor", title: "Request ended", message: () => "The seeker no longer needs this donor." },
  released: { to: "seeker", title: "Donor released the request", message: () => "The donor released this request. You can find another donor." },
  on_hold: { to: "seeker", title: "Request on hold", message: () => "This request is on hold for now." },
  active_again: { to: "both", title: "Request active again", message: () => "This request is active again." },
  unit_filled: { to: "both", title: "Unit filled", message: () => "This unit was filled by another donor." },
  donor_donated_elsewhere: { to: "both", title: "Donor donated elsewhere", message: () => "The donor donated for another request." },
  account_closed: { to: "both", title: "Request closed", message: () => "This request closed because an account was closed." },
  arrangement_confirmed: { to: "both", title: "Arrangement confirmed", message: () => "The arrangement is confirmed. Phone numbers are now shared." },
  cancel_arrangement: { to: "donor", title: "Arrangement cancelled", message: () => "The seeker cancelled the arrangement." },
  cant_proceed: { to: "seeker", title: "Donor can't proceed", message: () => "The donor can't proceed. You can find another donor." },
  start_time_extended: { to: "donor", title: "Start time extended", message: () => "The seeker gave you 24 more hours to start the donation." },
  donation_started: { to: "both", title: "Donation started", message: () => "The donation has started. The seeker marks it complete when it is done." },
  completed: { to: "both", title: "Donation completed", message: () => "Thank you. The donation is complete." },
  remind_seeker: { to: "seeker", title: "Please confirm the donation", message: () => "The donor asks you to mark the donation as complete if it is done." },
  confirmation_time_ended: { to: "both", title: "Confirmation time ended", message: () => "The arrangement was not confirmed in time." },
  donation_not_started: { to: "both", title: "Donation not started", message: () => "The donation was not started in time." },
  needs_attention: { to: "both", title: "Needs attention", message: () => "An Admin will review this donation." },
  pending_decision: { to: "seeker", title: "Response time ended", message: () => "The donor hasn't replied yet. Add 24 hours, make it Unlimited, find more donors or remove the request." },
  back_to_pending: { to: "donor", title: "Request still open", message: () => "The seeker still needs blood. The request is open again." },
  expired: { to: "seeker", title: "Request expired", message: () => "This request expired. You can find another donor." },
  a2_opened: { to: "seeker", title: "Keep this donor?", message: () => "The donor hasn't chosen you yet. Keep this donor or end the request with them." },
  kept: { to: "donor", title: "Seeker kept you", message: () => "The seeker still wants your help. Please choose them when you are ready." },
  checkin: { to: "seeker", title: "Do you still need blood?", message: () => "Your Unlimited request is open. Do you still need blood?" },
  checkin_second: { to: "seeker", title: "Do you still need blood?", message: () => "Please answer, or the request ends in 24 hours." },
  release_prompt: { to: "donor", title: "Release your held requests", message: () => "Please release requests that are on hold for you, so those seekers can find another donor." },
};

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

function createRequestLifecycleService({ repo, inApp, clock = () => new Date() }) {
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
    seekerName: str(a.fullName),
    seekerPhone: str(a.phone),
  });

  async function notify(card, event, version, toOverride) {
    const m = MESSAGES[event];
    if (!m || !inApp) return;
    const to = toOverride || m.to;
    const targets = [];
    if (to === "seeker" || to === "both") targets.push(card.seekerId);
    if (to === "donor" || to === "both") {
      const donor = await repo.getDonor(card.donorId);
      if (donor) targets.push(donor.userId);
    }
    for (const userId of targets) {
      await inApp.recordOnce({
        userId,
        eventKey: `v2:${card._id}:${event}:v${version}`,
        title: m.title,
        message: m.message(card),
        data: { screen: "RequestCard", params: { cardId: String(card._id) }, requestId: String(card._id), engine: "v2" },
      });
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

  /** The caller's role on the card, or null if they are not a participant. */
  async function roleOf(card, userId) {
    if (sameId(card.seekerId, userId)) return "seeker";
    const donor = await repo.getDonorByUserId(userId);
    if (donor && sameId(donor._id, card.donorId)) return "donor";
    return null;
  }

  async function view(card, role, now) {
    const [donor, request] = await Promise.all([repo.getDonor(card.donorId), repo.getRequest(card.lc.parentRequestId)]);
    const v = cardView(card, role, now, { donor });
    v.notes = request ? request.notes || "" : "";
    return v;
  }

  // ---------------------------------------------------------------- create (T-01)
  async function createSimpleRequest({ seekerUserId, body = {} }) {
    const now = clock();
    if (body.method != null && body.method !== "simple") return err(400, "METHOD_NOT_AVAILABLE");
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

    const request = await repo.createRequest({
      seekerId: seekerUserId,
      method: "simple",
      bloodGroup,
      location: { addressId: loc.addressId, province: loc.province, city: loc.city, addressLine: loc.addressLine },
      seekerName: loc.seekerName,
      seekerPhone: loc.seekerPhone,
      notes,
      validity: validity.unlimited ? { hours: null, unlimited: true } : validity,
      unitsTotal: 1,
    });
    // Every new Simple Request has its own Unit (D-18 A, D-19)
    const unit = await repo.createUnit({ requestId: request._id, index: 0 });
    const lc = sm.newSimpleCard({ parentRequestId: request._id, unitId: unit._id, validity, now });
    let card;
    try {
      card = await repo.createCard({
        seekerId: seekerUserId,
        donorId: body.donorId,
        requestedBloodType: bloodGroup,
        seekerName: loc.seekerName,
        seekerPhone: loc.seekerPhone,
        seekerLocation: { province: loc.province, city: loc.city, addressLine: loc.addressLine },
        requestedAt: now,
        lc,
      });
    } catch (e) {
      // A concurrent send for the same pair won (D-3)
      if (e && e.code === 11000) return err(409, "ALREADY_REQUESTED");
      throw e;
    }
    await repo.addUnitAttempt(unit._id, card._id);
    await record(card, "v2_created", { userId: seekerUserId, role: "seeker" }, now, { method: "simple", validity });
    await notify(card, "request_received", 0);
    return { ok: true, status: 201, request: { id: String(request._id), unitId: String(unit._id) }, card: await view(card, "seeker", now) };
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
      set.location = { addressId: loc.addressId, province: loc.province, city: loc.city, addressLine: loc.addressLine };
      seekerLocation = { province: loc.province, city: loc.city, addressLine: loc.addressLine };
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
    return { ok: true, status: 200, card: await view(card, role, clock()) };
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
      const saved = await repo.casCard(card._id, card.lc.version || 0, r.lc);
      if (!saved) continue;
      await record(saved, type, { role: "system" }, now, {
        holdReasons: saved.lc.holdReasons,
        final: saved.lc.final && saved.lc.final.status,
      });
      for (const e of r.effects) if (e.kind === "notify") await notify(saved, e.event, saved.lc.version, e.to);
      return saved;
    }
    return null;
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
          await notify(saved, e.event, saved.lc.version, e.to);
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
          await repo.releaseLock(donorId, saved._id);
          await repo.releaseUnit(unitId, saved._id);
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
          await notify(saved, "release_prompt", saved.lc.version, "donor");
          break;
        default:
          // lock_start is claimed before the card is written; unit_reopen is part of
          // lock_end; rejection_block is derived from the Rejected card itself.
          // reveal_contact is written with the card itself (contactRevealedAt).
          break;
      }
    }
    return hints;
  }

  // ---------------------------------------------------------------- actions
  async function act({ userId, cardId, action, body = {} }) {
    const now = clock();
    if (!SERVED_ACTIONS.has(action)) return err(404, "UNKNOWN_ACTION");
    const card = await repo.getCard(cardId);
    if (!card) return err(404, "NOT_FOUND");
    const role = await roleOf(card, userId);
    if (!role) return err(404, "NOT_FOUND");
    const changed = async (extra = {}) => err(409, "REQUEST_CHANGED", { card: await view(await repo.getCard(cardId), role, clock()), ...extra });

    // Stale taps: a version the client saw that is no longer current is refused (Q-SYS-1)
    if (body.version != null && Number(body.version) !== (card.lc.version || 0)) return changed();
    const reason = str(body.reason).slice(0, REASON_MAX) || null;
    if (action === "accept") {
      // Existing donor restrictions apply to accepting in both engines
      const donor = await repo.getDonor(card.donorId);
      if (!donor || donor.isSuspended) return err(403, "DONOR_SUSPENDED");
      if (donor.acceptBlockedUntil && new Date(donor.acceptBlockedUntil) > now) {
        return err(403, "DONOR_RESTRICTED", { until: new Date(donor.acceptBlockedUntil) });
      }
    }

    const result = sm.applyAction(card.lc, role, action, now, { reason });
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
    return { ok: true, status: 200, card: await view(saved, role, now), next: hints };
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
    const saved = await repo.casCard(card._id, card.lc.version || 0, result.lc);
    if (!saved) return { ok: false, code: "REQUEST_CHANGED" };
    await record(saved, `v2_${trigger}`, { role: "system" }, now, {
      from: card.lc.stage,
      to: saved.lc.stage,
      final: saved.lc.final && saved.lc.final.status,
    });
    await applyEffects(saved, result.effects, now);
    return { ok: true, trigger, card: saved };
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
    if (request.method !== "simple") return err(400, "METHOD_NOT_AVAILABLE");
    if (!body.donorId) return err(400, "DONOR_REQUIRED");
    const cards = await repo.listCardsOfRequest(request._id);
    const unitId = cards.length ? cards[0].lc.unitId : null;
    const unit = unitId ? await repo.getUnit(unitId) : null;
    if (!unit || unit.state === "filled" || unit.state === "removed") return err(409, "UNIT_CLOSED");

    const verdict = await requestability.check(repo, { seekerUserId, donorId: body.donorId, now });
    if (!verdict.ok) return verdict;

    let lc = sm.newSimpleCard({ parentRequestId: request._id, unitId: unit._id, validity: request.validity || {}, now });
    if (unit.state === "in_progress") lc = sm.addHold(lc, "unit_being_arranged", now).lc;
    let card;
    try {
      card = await repo.createCard({
        seekerId: seekerUserId,
        donorId: body.donorId,
        requestedBloodType: request.bloodGroup,
        seekerName: request.seekerName,
        seekerPhone: request.seekerPhone,
        seekerLocation: { province: request.location.province, city: request.location.city, addressLine: request.location.addressLine },
        requestedAt: now,
        lc,
      });
    } catch (e) {
      if (e && e.code === 11000) return err(409, "ALREADY_REQUESTED");
      throw e;
    }
    await repo.addUnitAttempt(unit._id, card._id);
    await record(card, "v2_created", { userId: seekerUserId, role: "seeker" }, now, { method: "simple", addedToUnit: String(unit._id) });
    await notify(card, "request_received", card.lc.version);
    return { ok: true, status: 201, card: await view(card, "seeker", now) };
  }

  return {
    createSimpleRequest,
    editRequest,
    getCard,
    act,
    releaseAll,
    addDonor,
    runDueTrigger,
    // Tests drive the effect runner directly for transitions served in later steps.
    __applyEffectsForTest: (saved, effects) => applyEffects(saved, effects, clock()),
  };
}

module.exports = { createRequestLifecycleService, BLOOD_GROUPS, VALIDITY_HOURS };
