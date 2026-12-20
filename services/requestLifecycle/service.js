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

  async function notify(card, event, version) {
    const m = MESSAGES[event];
    if (!m || !inApp) return;
    let userId = card.seekerId;
    if (m.to === "donor") {
      const donor = await repo.getDonor(card.donorId);
      if (!donor) return;
      userId = donor.userId;
    }
    await inApp.recordOnce({
      userId,
      eventKey: `v2:${card._id}:${event}:v${version}`,
      title: m.title,
      message: m.message(card),
      data: { screen: "RequestCard", params: { cardId: String(card._id) }, requestId: String(card._id), engine: "v2" },
    });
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
    const next = result.lc;
    if (next.final && next.final.status) next.final.byUserId = userId;
    const saved = await repo.casCard(card._id, card.lc.version || 0, next);
    // Another change was recorded first: the first event wins (D-42)
    if (!saved) return changed();

    await record(saved, `v2_${action}`, { userId, role }, now, {
      from: card.lc.stage,
      to: saved.lc.stage,
      final: saved.lc.final && saved.lc.final.status,
      reason,
    });
    const hints = [];
    for (const e of result.effects) {
      if (e.kind === "notify") await notify(saved, e.event, saved.lc.version);
      else if (e.kind === "offer_find_another") hints.push("find_another_donor");
      // rejection_block: derived from the Rejected card itself (requestability.js)
    }
    return { ok: true, status: 200, card: await view(saved, role, now), next: hints };
  }

  return { createSimpleRequest, editRequest, getCard, act };
}

module.exports = { createRequestLifecycleService, BLOOD_GROUPS, VALIDITY_HOURS };
