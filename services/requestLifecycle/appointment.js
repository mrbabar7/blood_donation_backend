// Appointment Request of the new Request Lifecycle (FD 10; UI/UX I; T-01, T-33, T-34).
//
// One BloodRequest with `appointment` set (the date and its fixed PKT times) and one
// or more Units. A single-unit Appointment takes several candidates on its Unit, as
// in Simple (Add Another Donor; Unit Being Arranged). A multi-unit Appointment has
// one card per Unit at a time, as in Streak, with no campaign-level status, and a
// failed Unit is refilled with Find Another Donor on the same Unit (Q-APT-6).
// Sending, adding and finding a donor are refused within 6h of the cutoff (D-17,
// Q-APT-3); the date can change only before any card has been Accepted (Q-APT-8).
// Card timers (T4, the Choose window, T2, T3, the cutoff) live in stateMachine.js.
const sm = require("./stateMachine");
const timers = require("./timers");
const requestability = require("./requestability");
const { STAGE } = require("./statuses");
const { finalView, placeOf } = require("./view");

// One or more Units (C2 p.23, FD 2); the approved specification sets no maximum.
const MIN_UNITS = 1;

const err = (status, code, extra = {}) => ({ ok: false, status, code, ...extra });
const iso = (d) => (d ? new Date(d).toISOString() : null);
const ms = (d) => (d == null ? null : new Date(d).getTime());
const sameId = (a, b) => a != null && b != null && String(a) === String(b);

function createAppointmentHandlers({ repo, clock, notify, record, changeCard, stamp, view, settleNewCard, resolveLocation, settleCard, sendLimit, BLOOD_GROUPS }) {
  async function getOwnAppointment(seekerUserId, requestId) {
    const request = await repo.getRequest(requestId);
    if (!request || request.method !== "appointment" || !request.appointment || !sameId(request.seekerId, seekerUserId)) return null;
    return request;
  }

  /** Writes the cutoff and the other deadlines already reached on the request's cards. */
  async function settleRequest(request, now) {
    for (const c of await repo.listCardsOfRequest(request._id)) if (sm.dueTrigger(c.lc, now)) await settleCard(c, now);
  }

  /** Times of a date the seeker may still pick now, or the refusal. */
  function timesFor(dateKey, now) {
    const appt = timers.appointmentTimes(dateKey);
    if (!appt) return err(400, "INVALID_APPOINTMENT_DATE");
    // D-17: not within 6h of the cutoff; the app suggests a Simple Request instead
    if (!timers.apptOpenFor(now, appt.cutoff)) return err(409, "APPOINTMENT_TOO_SOON", { suggest: "simple" });
    return { ok: true, appt };
  }

  // ---------------------------------------------------------------- send one card
  async function sendCard({ request, unit, donorId, seekerUserId, now, quota, holdForUnit = false }) {
    const verdict = await requestability.check(repo, { seekerUserId, donorId, now });
    if (!verdict.ok) return verdict;
    const multiUnit = (request.unitsTotal || 1) > 1;
    let lc = sm.newAppointmentCard({ parentRequestId: request._id, unitId: unit._id, appt: request.appointment, multiUnit, now });
    // Single-unit: a new candidate starts On Hold while another is past Choose (D-18 B)
    if (holdForUnit) lc = sm.addHold(lc, "unit_being_arranged", now).lc;
    stamp(lc);
    let card;
    try {
      card = await repo.createCard({
        seekerId: seekerUserId,
        donorId,
        requestedBloodType: request.bloodGroup,
        seekerName: request.seekerName,
        seekerPhone: request.seekerPhone,
        seekerLocation: placeOf(request.location),
        lc,
      }, { oneCardPerUnit: multiUnit });
    } catch (e) {
      if (e && e.code === 11000) return err(409, e.unitTaken ? "UNIT_HAS_CARD" : "ALREADY_REQUESTED");
      throw e;
    }
    quota.sent();
    await repo.addUnitAttempt(unit._id, card._id);
    await record(card, "v2_created", { userId: seekerUserId, role: "seeker" }, now, { method: "appointment", unitId: String(unit._id), date: request.appointment.date });
    await notify(card, "request_received", card.lc.version);
    card = await settleNewCard(card, now);
    return { ok: true, card };
  }

  // ---------------------------------------------------------------- create (T-01, A)
  /**
   * body: { bloodGroup, date ("YYYY-MM-DD", PKT), units (1 to 20, default 1),
   * donorIds (or donorId; at most one per Unit), addressId | location, notes }.
   * A donor who can't take a request is skipped and the rest still go; Units without
   * a donor stay open for Find Another Donor.
   */
  async function createAppointmentRequest({ seekerUserId, body = {} }) {
    const now = clock();
    // Non-cooperation restriction: at most one active request (FD 13), as for Simple
    const restriction = await repo.activeRestriction(seekerUserId, "seeker", now);
    if (restriction) {
      const open = new Set((await repo.listOpenCardsOfSeeker(seekerUserId)).map((c) => String(c.lc.parentRequestId)));
      if (open.size >= 1) return err(403, "SEEKER_RESTRICTED", { until: restriction.until });
    }
    const bloodGroup = String(body.bloodGroup || "").trim().toUpperCase();
    if (!BLOOD_GROUPS.includes(bloodGroup)) return err(400, "INVALID_BLOOD_GROUP");
    const units = body.units == null ? 1 : Number(body.units);
    if (!Number.isInteger(units) || units < MIN_UNITS) return err(400, "INVALID_UNITS");
    const times = timesFor(body.date, now);
    if (!times.ok) return times;
    const notes = String(body.notes || "").trim();
    if (notes.length > 1000) return err(400, "NOTES_TOO_LONG");
    const raw = Array.isArray(body.donorIds) ? body.donorIds : body.donorId ? [body.donorId] : [];
    const donorIds = [...new Set(raw.map(String))];
    if (!donorIds.length) return err(400, "DONOR_REQUIRED");
    if (donorIds.length > units) return err(400, "TOO_MANY_DONORS");
    const loc = await resolveLocation(seekerUserId, body);
    if (!loc) return err(400, "ADDRESS_REQUIRED", { requiresAddress: true });

    const verdicts = await Promise.all(donorIds.map((donorId) => requestability.check(repo, { seekerUserId, donorId, now })));
    const okIds = donorIds.filter((_, i) => verdicts[i].ok);
    const skipped = donorIds.map((donorId, i) => ({ donorId, code: verdicts[i].ok ? null : verdicts[i].code })).filter((x) => x.code);
    // One donor and they can't take a request: refuse with their reason, as Simple does
    if (!okIds.length) return donorIds.length === 1 ? verdicts[0] : err(409, "NO_DONOR_AVAILABLE", { skipped });

    // Every donor who can be asked needs a place; without enough places nothing is sent
    const quota = await sendLimit.reserve(seekerUserId, okIds.length);
    if (!quota.ok) return quota;
    try {
      const request = await repo.createRequest({
        seekerId: seekerUserId,
        method: "appointment",
        bloodGroup,
        location: { addressId: loc.addressId, ...placeOf(loc) },
        seekerName: loc.seekerName,
        seekerPhone: loc.seekerPhone,
        notes,
        validity: { hours: null, unlimited: false },
        unitsTotal: units,
        appointment: times.appt,
      });
      const unitDocs = [];
      for (let i = 0; i < units; i += 1) unitDocs.push(await repo.createUnit({ requestId: request._id, index: i }));
      const sent = [];
      let first = null;
      for (const [i, donorId] of okIds.entries()) {
        const r = await sendCard({ request, unit: unitDocs[i], donorId, seekerUserId, now, quota });
        if (r.ok) {
          sent.push(String(r.card._id));
          first = first || r.card;
        } else skipped.push({ donorId, code: r.code });
      }
      if (!first) return err(409, "NO_DONOR_AVAILABLE", { skipped });
      return {
        ok: true,
        status: 201,
        request: { id: String(request._id), unitId: String(unitDocs[0]._id) },
        card: await view(first, "seeker", now),
        sent,
        skipped,
        appointment: await appointmentView(await repo.getRequest(request._id), now),
      };
    } finally {
      await quota.done();
    }
  }

  // ---------------------------------------------------------------- reading (I.2, I.3)
  async function appointmentView(request, now) {
    const a = request.appointment || {};
    const [units, cards] = await Promise.all([repo.listUnitsOfRequest(request._id), repo.listCardsOfRequest(request._id)]);
    const multiUnit = (request.unitsTotal || 1) > 1;
    const byUnit = new Map();
    for (const card of cards) {
      const k = String(card.lc.unitId);
      if (!byUnit.has(k)) byUnit.set(k, []);
      byUnit.get(k).push(card);
    }
    const donors = new Map((cards.length ? await repo.listDonors([...new Set(cards.map((x) => String(x.donorId)))]) : []).map((x) => [String(x._id), x]));
    const unitViews = [];
    for (const [i, u] of units.filter((x) => x.state !== "removed").sort((x, y) => x.index - y.index).entries()) {
      const attempts = (byUnit.get(String(u._id)) || []).sort((x, y) => ms(x.createdAt) - ms(y.createdAt));
      const open = attempts.filter((x) => !sm.isFinal(x.lc));
      const state = u.state === "filled" ? "filled" : open.length ? "in_progress" : "open";
      unitViews.push({
        id: String(u._id),
        number: i + 1,
        state,
        cards: await Promise.all(open.map((c) => view(c, "seeker", now))),
        attempts: attempts
          .map((x, n) => ({
            number: n + 1,
            cardId: String(x._id),
            donorId: String(x.donorId),
            donorName: (donors.get(String(x.donorId)) || {}).fullName || "",
            createdAt: iso(x.createdAt),
            stage: x.lc.stage,
            final: finalView(x.lc),
          }))
          .reverse(),
      });
    }
    const counts = { completed: 0, in_progress: 0, open: 0 };
    for (const u of unitViews) counts[u.state === "filled" ? "completed" : u.state] += 1;
    const beforeTooSoon = timers.apptOpenFor(now, a.cutoff);
    const anyAccepted = cards.some((c) => !!c.lc.acceptedAt);
    const anyOpen = cards.some((c) => !sm.isFinal(c.lc));
    const unfilled = unitViews.some((u) => u.state !== "filled");
    return {
      id: String(request._id),
      method: "appointment",
      bloodGroup: request.bloodGroup,
      date: a.date,
      cutoff: iso(a.cutoff),
      chooseOpensAt: iso(a.chooseOpensAt),
      dateEnd: iso(a.dateEnd),
      multiUnit,
      unitsTotal: unitViews.length,
      counts,
      location: request.location ? { city: request.location.city || "", province: request.location.province || "" } : null,
      notes: request.notes || "",
      createdAt: iso(request.createdAt),
      units: unitViews,
      version: request.version || 0,
      allowed: {
        // Q-APT-8: before any Accept, and not within 6h of the cutoff
        changeDate: anyOpen && !anyAccepted && beforeTooSoon,
        changeDateReason: anyAccepted ? "APPOINTMENT_ACCEPTED" : !beforeTooSoon ? "APPOINTMENT_TOO_SOON" : null,
        findAnother: unfilled && beforeTooSoon,
        findAnotherReason: !unfilled ? null : beforeTooSoon ? null : "APPOINTMENT_TOO_SOON",
      },
    };
  }

  async function getAppointment({ userId, requestId }) {
    const request = await getOwnAppointment(userId, requestId);
    if (!request) return err(404, "NOT_FOUND");
    await settleRequest(request, clock());
    return { ok: true, status: 200, appointment: await appointmentView(request, clock()) };
  }

  // ---------------------------------------------------------------- change the date (Q-APT-8)
  async function changeDate({ userId, requestId, body = {} }) {
    const now = clock();
    const request = await getOwnAppointment(userId, requestId);
    if (!request) return err(404, "NOT_FOUND");
    if (body.version != null && Number(body.version) !== (request.version || 0)) return err(409, "REQUEST_CHANGED", { appointment: await appointmentView(request, now) });
    const times = timesFor(body.date, now);
    if (!times.ok) return times;
    // The same date is not a change: nothing is written and nobody is notified
    if (times.appt.date === request.appointment.date) return { ok: true, status: 200, unchanged: true, appointment: await appointmentView(request, now) };
    // The current date's cutoff decides first: a date is not moved after it has passed
    await settleRequest(request, now);
    const cards = await repo.listCardsOfRequest(request._id);
    if (cards.some((c) => !!c.lc.acceptedAt)) return err(409, "APPOINTMENT_ACCEPTED", { appointment: await appointmentView(request, now) });
    const open = cards.filter((c) => !sm.isFinal(c.lc));
    if (!open.length) return err(409, "REQUEST_CHANGED", { appointment: await appointmentView(request, now) });
    // The same rule the app is shown (allowed.changeDate): not within 6h of the cutoff
    if (!timers.apptOpenFor(now, request.appointment.cutoff)) return err(409, "APPOINTMENT_TOO_SOON", { appointment: await appointmentView(request, now) });
    const saved = await repo.casRequest(request._id, request.version || 0, { appointment: times.appt });
    if (!saved) return err(409, "REQUEST_CHANGED", { appointment: await appointmentView(await repo.getRequest(request._id), now) });
    for (const c of open) await changeCard(c._id, (lc) => sm.rescheduleAppointment(lc, now, times.appt), "v2_appointment_date_changed", now);
    await repo.appendEvent({
      requestId: open[0]._id,
      type: "v2_appointment_date_changed",
      actorUserId: userId,
      actorRole: "seeker",
      at: now,
      data: { requestId: String(request._id), from: request.appointment.date, to: times.appt.date },
      eventKey: `v2appt:${request._id}:v${saved.version}`,
    });
    return { ok: true, status: 200, appointment: await appointmentView(await repo.getRequest(request._id), now) };
  }

  // ---------------------------------------------------------------- Add / Find Another Donor
  /**
   * Single-unit: another candidate on the Unit (Add Another Donor for This Unit, or
   * Find Another Donor after a card ended). Multi-unit: a donor for a Unit with no
   * open card. Both are refused within 6h of the cutoff (Q-APT-3).
   */
  async function addAppointmentDonor({ seekerUserId, requestId, unitId = null, body = {} }) {
    const now = clock();
    const request = await getOwnAppointment(seekerUserId, requestId);
    if (!request) return err(404, "NOT_FOUND");
    if (!body.donorId) return err(400, "DONOR_REQUIRED");
    if (!timers.apptOpenFor(now, request.appointment.cutoff)) return err(409, "APPOINTMENT_TOO_SOON", { suggest: "simple" });
    const multiUnit = (request.unitsTotal || 1) > 1;
    const units = (await repo.listUnitsOfRequest(request._id)).filter((u) => u.state !== "removed").sort((a, b) => a.index - b.index);
    const unit = unitId ? units.find((u) => sameId(u._id, unitId)) : multiUnit ? null : units[0];
    if (!unit) return err(unitId ? 404 : 400, unitId ? "NOT_FOUND" : "UNIT_REQUIRED");
    if (unit.state === "filled") return err(409, "UNIT_CLOSED");
    const open = await repo.listOpenCardsOfUnit(unit._id, null);
    // Multi-unit: one card per Unit at a time (Q-APT-6)
    if (multiUnit && open.length) return err(409, "UNIT_HAS_CARD");
    const quota = await sendLimit.reserve(seekerUserId, 1);
    if (!quota.ok) return quota;
    const r = await sendCard({ request, unit, donorId: body.donorId, seekerUserId, now, quota, holdForUnit: !multiUnit && unit.state === "in_progress" }).finally(quota.done);
    if (!r.ok) return r;
    return { ok: true, status: 201, card: await view(r.card, "seeker", now) };
  }

  /** Card view extra: the appointment's Unit number on a multi-unit request (I.3). */
  async function cardAppointmentInfo(card, request) {
    if (!request || request.method !== "appointment") return null;
    if ((request.unitsTotal || 1) <= 1) return { requestId: String(request._id), unitNumber: null, unitsTotal: 1 };
    const units = (await repo.listUnitsOfRequest(request._id)).filter((u) => u.state !== "removed").sort((a, b) => a.index - b.index);
    const n = units.findIndex((u) => sameId(u._id, card.lc.unitId));
    return { requestId: String(request._id), unitNumber: n >= 0 ? n + 1 : null, unitsTotal: units.length };
  }

  return { createAppointmentRequest, getAppointment, changeDate, addAppointmentDonor, appointmentView, cardAppointmentInfo, sendCard, STAGE_PENDING: STAGE.PENDING };
}

module.exports = { createAppointmentHandlers, MIN_UNITS };
