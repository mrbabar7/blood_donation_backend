// Streak Parent Campaign of the new Request Lifecycle (FD 11; UI/UX H; T-35 to T-40).
//
// A Streak request is one BloodRequest with `campaign` set, 2 to 20 Units, and one
// card per Unit at a time (OC-1). Cards follow the shared stage rules in
// stateMachine.js with the shared Campaign Deadline (CD) in place of T1. This
// module owns what happens at the campaign level: create, the CD and the 12h
// decision, extend / Unlimited / End, Adjust Units, the Unlimited check-in, the
// guided replacement offer and Find Another Donor, and the final campaign status.
//
// Every campaign write is a compare-and-set on the request's `version`; every card
// change goes through the service's changeCard (compare-and-set on lc.version).
const sm = require("./stateMachine");
const timers = require("./timers");
const requestability = require("./requestability");
const notifications = require("./notifications");
const seekability = require("./seekability");
const donorPages = require("./donorPages");
const { STAGE, FINAL } = require("./statuses");
const { finalView, placeOf, distanceOf } = require("./view");
const { needsYouAction } = require("./lists");
const { formatPktClock, pktDateKey } = require("../../utils/pkt");

const { T } = timers;
const MIN_UNITS = 2;
const MAX_UNITS = 20;
const EXTEND_DAYS = Object.freeze([1, 2, 3]);
const FINAL_STATUSES = Object.freeze(["fulfilled", "partially_fulfilled", "not_fulfilled"]);
const COMPLETED = new Set([FINAL.COMPLETED_SEEKER_CONFIRMED, FINAL.COMPLETED_ADMIN_VERIFIED]);
// Endings that do not reopen the Unit (FD 11.3): completed, the campaign ended, a removed Unit.
const NOT_REOPENING = new Set([...COMPLETED, FINAL.CAMPAIGN_ENDED, FINAL.UNIT_FILLED]);

const err = (status, code, extra = {}) => ({ ok: false, status, code, ...extra });
const iso = (d) => (d ? new Date(d).toISOString() : null);
const ms = (d) => (d == null ? null : new Date(d).getTime());
const sameId = (a, b) => a != null && b != null && String(a) === String(b);
const isFinalCampaign = (c) => !!c && FINAL_STATUSES.includes(c.status);
const isOpenCampaign = (c) => !!c && (c.status === "active" || c.status === "awaiting_decision");

/** When the worker must look at the campaign next. */
function nextAtOf(c) {
  if (!c) return null;
  if (c.status === "awaiting_decision") return c.decisionDueAt || null;
  if (c.status !== "active") return null;
  if (!c.unlimited) return c.cd || null;
  const ci = c.checkIn || {};
  if (ci.promptedAt) return new Date(ms(ci.promptedAt) + T.CHECKIN_ANSWER);
  return ci.nextAt || null;
}

/** The campaign trigger due now, if any (T-35, T-37, the Unlimited check-in). Pure. */
function campaignDue(c, now) {
  if (!c) return null;
  const n = ms(now);
  if (c.status === "active" && !c.unlimited && c.cd && ms(c.cd) <= n) return "cd_reached";
  if (c.status === "awaiting_decision" && c.decisionDueAt && ms(c.decisionDueAt) <= n) return "decision_lapse";
  if (c.status === "active" && c.unlimited) {
    const ci = c.checkIn || {};
    if (ci.promptedAt && ms(ci.promptedAt) + T.CHECKIN_ANSWER <= n) return (ci.prompts || 0) >= 2 ? "checkin_unanswered" : "checkin_second_prompt";
    if (!ci.promptedAt && ci.nextAt && ms(ci.nextAt) <= n) return "checkin_prompt";
  }
  return null;
}

/** Final campaign status from the completed Units (T-39). */
function finalStatusOf(completed, total) {
  if (completed >= total && total > 0) return "fulfilled";
  return completed > 0 ? "partially_fulfilled" : "not_fulfilled";
}

function createCampaignHandlers({ repo, clock, notify, record, changeCard, stamp, inApp = null, push = null, view, settleNewCard, resolveLocation, sendLimit, BLOOD_GROUPS }) {
  // ---------------------------------------------------------------- notifications
  // Campaign-level events go to the seeker only (FD 14.3): In-App once, then Push.
  async function notifySeeker(request, event, key) {
    if (!inApp) return;
    const c = request.campaign || {};
    if (c.endedBy === "account_closed") return; // nobody is there to read it
    const by = event === "campaign_decision" ? c.decisionDueAt : null;
    const [title, message] = notifications.campaignText(event, { by }, await repo.getUserLanguage(request.seekerId));
    const data = { screen: "Campaign", engine: "v2", event, requestId: String(request._id), params: { requestId: String(request._id) }, role: "seeker" };
    const eventKey = `v2camp:${request._id}:${event}:${key}`;
    const row = { title, message, data };
    const { created, id } = await inApp.recordOnce({ userId: request.seekerId, eventKey, ...row });
    if (!created || !push) return;
    push.emitInApp(request.seekerId, { _id: id, userId: String(request.seekerId), eventKey, category: "lifecycle", link: "", isRead: false, createdAt: new Date(), ...row, priority: notifications.priorityOf(event, "seeker", notifications.CAMPAIGN_EVENTS[event].push), pushCategory: "requests" });
    if (notifications.CAMPAIGN_EVENTS[event].push) await push.pushTo(request.seekerId, { title, message, category: "requests", data });
  }

  async function recordCampaign(request, type, actor, at, data = {}) {
    await repo.appendEvent({
      requestId: request._id,
      type,
      actorUserId: actor.userId || null,
      actorRole: actor.role,
      at,
      data: { campaign: true, ...data },
      eventKey: `v2camp:${request._id}:v${request.version}:${type}`,
    });
  }

  /** Writes the campaign with a compare-and-set on the request's version. */
  async function saveCampaign(request, campaign, extra = {}) {
    const c = { ...campaign };
    c.nextAt = nextAtOf(c);
    return repo.casRequest(request._id, request.version || 0, { campaign: c, ...extra });
  }

  // ---------------------------------------------------------------- reading
  const unitStateOf = (unit, current) => {
    if (unit.state === "removed") return "removed";
    if (unit.state === "filled") return "filled";
    return current ? "in_progress" : "open";
  };

  /** What the seeker sees of the campaign (H.1 to H.6). */
  async function campaignView(request, now) {
    const c = request.campaign || {};
    const [units, cards] = await Promise.all([repo.listUnitsOfRequest(request._id), repo.listCardsOfRequest(request._id)]);
    const byUnit = new Map();
    for (const card of cards) {
      const k = String(card.lc.unitId);
      if (!byUnit.has(k)) byUnit.set(k, []);
      byUnit.get(k).push(card);
    }
    const live = units.filter((u) => u.state !== "removed").sort((a, b) => a.index - b.index);
    const donors = new Map((cards.length ? await repo.listDonors([...new Set(cards.map((x) => String(x.donorId)))]) : []).map((x) => [String(x._id), x]));
    const ofUnit = (u) => (byUnit.get(String(u._id)) || []).sort((a, b) => ms(a.createdAt) - ms(b.createdAt));
    // Newest first (H.4)
    const attemptViews = (attempts) =>
      attempts
        .map((a, n) => ({
          number: n + 1,
          cardId: String(a._id),
          donorId: String(a.donorId),
          donorName: (donors.get(String(a.donorId)) || {}).fullName || "",
          createdAt: iso(a.createdAt),
          stage: a.lc.stage,
          final: finalView(a.lc),
        }))
        .reverse();
    const unitViews = [];
    for (const [i, u] of live.entries()) {
      const attempts = ofUnit(u);
      const current = attempts.find((x) => !sm.isFinal(x.lc)) || null;
      const state = unitStateOf(u, current);
      const removable = state === "open" || (current && [STAGE.PENDING, STAGE.ACCEPTED].includes(current.lc.stage));
      unitViews.push({
        id: String(u._id),
        number: i + 1,
        state,
        offerUntil: state === "open" && u.offerUntil && ms(u.offerUntil) > ms(now) ? iso(u.offerUntil) : null,
        current: current ? await view(current, "seeker", now) : null,
        attempts: attemptViews(attempts),
        // The Campaign Deadline cuts this donor's choose window short, so an extension lengthens it (H.5)
        windowCapped: !!(current && c.status === "active" && current.lc.stage === STAGE.ACCEPTED && !sm.isHeld(current.lc) && current.lc.deadline && current.lc.deadline.capped),
        removable: !!removable,
      });
    }
    const counts = { completed: 0, in_progress: 0, open: 0 };
    for (const u of unitViews) counts[u.state === "filled" ? "completed" : u.state] += 1;
    const open = isOpenCampaign(c);
    const lessThan12h = !c.unlimited && c.cd && ms(c.cd) - ms(now) < T.ADJUST_MIN_BEFORE_CD;
    const decisionPending = c.status === "awaiting_decision";
    return {
      id: String(request._id),
      method: "streak",
      bloodGroup: request.bloodGroup,
      status: c.status,
      unitsTotal: unitViews.length,
      counts,
      cd: c.unlimited ? null : iso(c.cd),
      unlimited: !!c.unlimited,
      decisionDueAt: decisionPending ? iso(c.decisionDueAt) : null,
      checkIn: c.unlimited ? { nextAt: iso(c.checkIn && c.checkIn.nextAt), promptedAt: iso(c.checkIn && c.checkIn.promptedAt), prompts: (c.checkIn && c.checkIn.prompts) || 0, answerBy: c.checkIn && c.checkIn.promptedAt ? iso(new Date(ms(c.checkIn.promptedAt) + T.CHECKIN_ANSWER)) : null } : null,
      endedBy: c.endedBy || null,
      endedAt: iso(c.endedAt),
      finalAt: iso(c.finalAt),
      location: request.location ? { city: request.location.city || "", province: request.location.province || "" } : null,
      notes: request.notes || "",
      createdAt: iso(request.createdAt),
      units: unitViews,
      // Units taken out with Adjust Units keep their attempts in the campaign's history (H.6)
      removedUnits: units
        .filter((u) => u.state === "removed")
        .map((u) => ({ id: String(u._id), removedAt: iso(u.removedAt), attempts: attemptViews(ofUnit(u)) }))
        .filter((u) => u.attempts.length),
      version: request.version || 0,
      // What the seeker can do now; the app shows exactly this (D-22)
      allowed: {
        extend: open && !c.unlimited,
        makeUnlimited: open && !c.unlimited,
        end: open,
        adjust: open,
        increase: open && unitViews.length < MAX_UNITS && !lessThan12h,
        increaseReason: !open ? null : unitViews.length >= MAX_UNITS ? "MAX_UNITS" : lessThan12h ? "ADJUST_NEEDS_12H" : null,
        decrease: open && unitViews.length > MIN_UNITS && unitViews.some((u) => u.removable),
        findAnother: c.status === "active",
        findAnotherReason: decisionPending ? "CAMPAIGN_DECISION_PENDING" : open ? null : "CAMPAIGN_NOT_ACTIVE",
        checkIn: !!(c.status === "active" && c.unlimited && c.checkIn && c.checkIn.promptedAt),
      },
    };
  }

  /**
   * The seeker's campaigns as list items (N-6): one per campaign, with its unit
   * progress and the most urgent thing that waits on the seeker inside it. That is,
   * nearest deadline first: the campaign decision or check-in, a card that needs the
   * seeker, or an open Unit (UI/UX F).
   */
  async function campaignItems(seekerUserId, now, limit) {
    const out = [];
    for (const found of await repo.listCampaignsOfSeeker(seekerUserId, limit)) {
      let request = found;
      if (campaignDue(request.campaign, now)) {
        await settleCampaign(request._id, now);
        request = (await repo.getRequest(request._id)) || request;
      }
      out.push(await campaignItem(request, now));
    }
    return out;
  }

  async function campaignItem(request, now) {
    const ended = isFinalCampaign(request.campaign);
    // A final campaign shows its result only; its Units are read on its own screen
    const v = ended ? null : await campaignView(request, now);
    const c = request.campaign;
    const total = request.unitsTotal || 0;
    const done = c.completedUnits || 0;
    const cards = v ? v.units.filter((u) => u.current).map((u) => ({ unit: u, card: u.current })) : [];
    const waiting = [];
    if (v) {
      if (c.status === "awaiting_decision") waiting.push({ kind: "campaign_decision", at: v.decisionDueAt });
      if (v.allowed.checkIn) waiting.push({ kind: "campaign_checkin", at: iso(new Date(ms(c.checkIn.promptedAt) + T.CHECKIN_ANSWER)) });
      for (const { unit, card } of cards) {
        const action = needsYouAction(card);
        if (action) waiting.push({ kind: action, at: card.deadline ? card.deadline.at : null, cardId: card.id, unitNumber: unit.number, donorName: card.donor.name || "" });
      }
      if (v.allowed.findAnother) {
        for (const u of v.units) if (u.state === "open") waiting.push({ kind: "open_unit", at: u.offerUntil, unitId: u.id, unitNumber: u.number });
      }
    }
    const when = (x) => (x.at ? ms(x.at) : Infinity);
    waiting.sort((a, b) => when(a) - when(b));
    const first = waiting[0] || null;
    const at = first && first.at ? first.at : v && v.cd;
    return {
      id: String(request._id),
      kind: "campaign",
      engine: "v2",
      role: "seeker",
      method: "streak",
      requestId: String(request._id),
      bloodGroup: request.bloodGroup,
      stage: null,
      label: null,
      holdReasons: [],
      allowedActions: [],
      final: ended ? { status: c.status, at: iso(c.finalAt || c.endedAt), by: c.endedBy || "system" } : null,
      deadline: at
        ? { kind: first && first.at ? first.kind : "cd", at, pktTime: formatPktClock(new Date(at)), pktDate: pktDateKey(new Date(at)), remainingMs: Math.max(0, ms(at) - ms(now)) }
        : null,
      campaign: {
        status: c.status,
        unitsTotal: v ? v.unitsTotal : total,
        counts: v ? v.counts : { completed: done, in_progress: 0, open: Math.max(0, total - done) },
        // One segment per Unit, coloured by its card (H.1)
        units: v ? v.units.map((u) => ({ number: u.number, state: u.state, stage: u.current ? u.current.stage : null, held: !!(u.current && u.current.holdReasons.length) })) : [],
        cd: c.unlimited ? null : iso(c.cd),
        unlimited: !!c.unlimited,
      },
      attention: first ? { ...first, count: waiting.length } : null,
      cardChips: [...new Set(cards.map(({ card }) => (card.holdReasons.length ? "on_hold" : card.stage)))],
      donorNames: cards.map(({ card }) => (card.donor && card.donor.name) || "").filter(Boolean),
      seeker: { id: String(request.seekerId), name: request.seekerName || "" },
      donor: null,
      location: { province: (request.location && request.location.province) || "", city: (request.location && request.location.city) || "" },
      createdAt: iso(request.createdAt),
      version: request.version || 0,
    };
  }

  async function getOwnCampaign(seekerUserId, requestId) {
    const request = await repo.getRequest(requestId);
    if (!request || request.method !== "streak" || !request.campaign || !sameId(request.seekerId, seekerUserId)) return null;
    return request;
  }

  /**
   * Writes the campaign outcomes already due (the Campaign Deadline, the 12h
   * decision, a check-in) without waiting for the worker. True when one was due.
   */
  async function settleCampaign(requestId, now) {
    let ran = false;
    for (let i = 0; i < 4; i += 1) {
      const request = await repo.getRequest(requestId);
      if (!request || !request.campaign || !campaignDue(request.campaign, now)) break;
      ran = true;
      await runCampaignTrigger(requestId);
    }
    return ran;
  }

  async function getCampaign({ userId, requestId }) {
    if (!(await getOwnCampaign(userId, requestId))) return err(404, "NOT_FOUND");
    await settleCampaign(requestId, clock());
    const request = await getOwnCampaign(userId, requestId);
    if (!request) return err(404, "NOT_FOUND");
    return { ok: true, status: 200, campaign: await campaignView(request, clock()) };
  }

  // ---------------------------------------------------------------- send one card
  async function sendCard({ request, unit, donorId, seekerUserId, now, quota }) {
    const verdict = await requestability.check(repo, { seekerUserId, donorId, now });
    if (!verdict.ok) return verdict;
    const c = request.campaign;
    const lc = stamp(sm.newStreakCard({ parentRequestId: request._id, unitId: unit._id, cd: c.cd, unlimited: c.unlimited, now }));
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
      }, { oneCardPerUnit: true });
    } catch (e) {
      if (e && e.code === 11000) return err(409, e.unitTaken ? "UNIT_HAS_CARD" : "ALREADY_REQUESTED");
      throw e;
    }
    quota.sent();
    await repo.addUnitAttempt(unit._id, card._id);
    await repo.updateUnit(unit._id, { offerUntil: null });
    await record(card, "v2_created", { userId: seekerUserId, role: "seeker" }, now, { method: "streak", unitId: String(unit._id) });
    await notify(card, "request_received", card.lc.version);
    card = await settleNewCard(card, now);
    return { ok: true, card };
  }

  // ---------------------------------------------------------------- create (T-01, K)
  /**
   * body: { bloodGroup, units (2 to 20), date ("YYYY-MM-DD", optional), donorIds
   * (one per Unit, at most `units`), addressId | location, notes }.
   * Each donor goes through the same requestability check as any send; a donor who
   * can't take a request is skipped and the rest still go (FD 13.4 (7)). Units
   * without a donor stay open.
   */
  async function createStreakRequest({ seekerUserId, body = {} }) {
    const now = clock();
    const restriction = await repo.activeRestriction(seekerUserId, "seeker", now);
    if (restriction) return err(403, "SEEKER_RESTRICTED", { until: restriction.until });
    const bloodGroup = String(body.bloodGroup || "").trim().toUpperCase();
    if (!BLOOD_GROUPS.includes(bloodGroup)) return err(400, "INVALID_BLOOD_GROUP");
    const units = Number(body.units);
    if (!Number.isInteger(units) || units < MIN_UNITS || units > MAX_UNITS) return err(400, "INVALID_UNITS");
    const cd = timers.campaignDeadline(now, body.date || null);
    if (!cd) return err(400, "INVALID_CAMPAIGN_DATE");
    const notes = String(body.notes || "").trim();
    if (notes.length > 1000) return err(400, "NOTES_TOO_LONG");
    const donorIds = [...new Set((Array.isArray(body.donorIds) ? body.donorIds : []).map(String))];
    if (!donorIds.length) return err(400, "DONOR_REQUIRED");
    if (donorIds.length > units) return err(400, "TOO_MANY_DONORS");
    const loc = await resolveLocation(seekerUserId, body);
    if (!loc) return err(400, "ADDRESS_REQUIRED", { requiresAddress: true });

    // Check every donor first: a campaign where nobody can be asked is not created.
    const verdicts = await Promise.all(donorIds.map((donorId) => requestability.check(repo, { seekerUserId, donorId, now })));
    const okIds = donorIds.filter((_, i) => verdicts[i].ok);
    const skipped = donorIds.map((donorId, i) => ({ donorId, code: verdicts[i].ok ? null : verdicts[i].code })).filter((x) => x.code);
    if (!okIds.length) return err(409, "NO_DONOR_AVAILABLE", { skipped });

    const campaign = { status: "active", cd, unlimited: false, decisionDueAt: null, checkIn: { nextAt: null, promptedAt: null, prompts: 0 }, endedAt: null, endedBy: null, finalAt: null, completedUnits: 0 };
    campaign.nextAt = nextAtOf(campaign);
    // Every donor who can be asked needs a place; without enough places nothing is sent
    const quota = await sendLimit.reserve(seekerUserId, okIds.length);
    if (!quota.ok) return quota;
    try {
      const request = await repo.createRequest({
        seekerId: seekerUserId,
        method: "streak",
        bloodGroup,
        location: { addressId: loc.addressId, ...placeOf(loc) },
        seekerName: loc.seekerName,
        seekerPhone: loc.seekerPhone,
        notes,
        validity: { hours: null, unlimited: false },
        unitsTotal: units,
        campaign,
      });
      const unitDocs = [];
      for (let i = 0; i < units; i += 1) unitDocs.push(await repo.createUnit({ requestId: request._id, index: i }));
      const sent = [];
      for (const [i, donorId] of okIds.entries()) {
        const r = await sendCard({ request, unit: unitDocs[i], donorId, seekerUserId, now, quota });
        if (r.ok) sent.push(String(r.card._id));
        else skipped.push({ donorId, code: r.code });
      }
      await recordCampaign(request, "v2_campaign_created", { userId: seekerUserId, role: "seeker" }, now, { units, cd: iso(cd), sent: sent.length, skipped: skipped.length });
      const fresh = await repo.getRequest(request._id);
      return { ok: true, status: 201, request: { id: String(request._id) }, sent, skipped, campaign: await campaignView(fresh, now) };
    } finally {
      await quota.done();
    }
  }

  // ---------------------------------------------------------------- Find Another Donor (FD 11.3)
  async function findAnotherDonor({ seekerUserId, requestId, unitId, body = {} }) {
    const now = clock();
    if (!(await getOwnCampaign(seekerUserId, requestId))) return err(404, "NOT_FOUND");
    await settleCampaign(requestId, now);
    const request = await getOwnCampaign(seekerUserId, requestId);
    const c = request.campaign;
    if (c.status === "awaiting_decision") return err(409, "CAMPAIGN_DECISION_PENDING");
    if (c.status !== "active") return err(409, "CAMPAIGN_NOT_ACTIVE");
    if (!body.donorId) return err(400, "DONOR_REQUIRED");
    const unit = await repo.getUnit(unitId);
    if (!unit || !sameId(unit.requestId, request._id) || unit.state === "removed") return err(404, "NOT_FOUND");
    if (unit.state === "filled") return err(409, "UNIT_CLOSED");
    // One Unit = one card at a time (OC-1)
    if ((await repo.listOpenCardsOfUnit(unit._id, null)).length) return err(409, "UNIT_HAS_CARD");
    const quota = await sendLimit.reserve(seekerUserId, 1);
    if (!quota.ok) return quota;
    const r = await sendCard({ request, unit, donorId: body.donorId, seekerUserId, now, quota }).finally(quota.done);
    if (!r.ok) return r;
    return { ok: true, status: 201, card: await view(r.card, "seeker", now) };
  }

  // ---------------------------------------------------------------- suggested donors (H.3, H.4)
  /**
   * A page of the donors who can take a request from this seeker now, for a new request,
   * another donor or a replacement. Never listed (FD 11.3): donors already active with
   * this seeker, the donor who declined in the last 24h, committed, resting, unavailable
   * and restricted donors. The order and the paging are in donorPages.js.
   *
   * `requestId`: any request of this seeker. Its blood group and location are used, so
   * the app never asks for them again. For a new request the app sends the blood group
   * and `addressId`, the saved address the request will use. `cursor`: the `nextCursor`
   * of the page before; it is refused for another request, blood group or place.
   */
  async function suggestDonors({ seekerUserId, query = {} }) {
    const now = clock();
    let bloodGroup = String(query.bloodGroup || "").trim().toUpperCase();
    let city = String(query.city || "").trim();
    let province = String(query.province || "").trim();
    let place = null;
    if (query.requestId) {
      // Add / Find Another Donor on a request of this seeker
      const request = await repo.getRequest(query.requestId);
      if (!request || !sameId(request.seekerId, seekerUserId)) return err(404, "NOT_FOUND");
      bloodGroup = request.bloodGroup;
      place = request.location;
    } else if (query.addressId) {
      place = await repo.getAddress(query.addressId, seekerUserId);
      if (!place) return err(404, "NOT_FOUND");
    }
    if (place) {
      city = place.city || "";
      province = place.province || "";
    }
    if (!BLOOD_GROUPS.includes(bloodGroup)) return err(400, "INVALID_BLOOD_GROUP");
    const coords = (place && place.coords) || {};
    const spec = { seekerUserId, bloodGroup, city, province, near: { lat: coords.latitude, lng: coords.longitude }, now };
    const after = donorPages.decodeCursor(spec, query.cursor);
    if (after === undefined) return err(400, "INVALID_CURSOR");
    const { rows, more, total } = await repo.pageDonorsToAsk(spec, { after, take: donorPages.parseCount(query.count) });
    const last = rows[rows.length - 1];
    return {
      ok: true,
      status: 200,
      donors: rows.map(({ donor: d, pending, accepted }) => ({
        _id: String(d._id),
        fullName: d.fullName || "",
        bloodType: d.bloodType || "",
        district: d.district || "",
        province: d.province || "",
        distance: distanceOf({ coords }, d),
        lifecycle: { openCardId: null, rejectionBlockUntil: null, pending, accepted, open: pending + accepted, seekability: seekability.seekabilityOf(d, pending + accepted, now).percent },
      })),
      // Donors on all pages, sent with the first page only; null when unknown
      total,
      nextCursor: more ? donorPages.encodeCursor(spec, { tier: last.tier, open: last.pending + last.accepted, name: last.donor.fullName || "", id: last.donor._id }) : null,
    };
  }

  // ---------------------------------------------------------------- campaign changes
  async function cardsOf(request) {
    return (await repo.listCardsOfRequest(request._id)).filter((x) => !sm.isFinal(x.lc));
  }

  async function renewCards(request, now, { cd, unlimited }) {
    let renewed = 0;
    for (const card of await cardsOf(request)) {
      const saved = await changeCard(card._id, (lc) => sm.renewForCampaign(lc, now, { cd, unlimited }), "v2_campaign_renewed", now);
      if (saved && saved.lc.version !== card.lc.version) renewed += 1;
    }
    return renewed;
  }

  /** T-37: Closing; open cards end as Campaign Ended; final at once when nothing is committed. */
  async function endCampaign(request, now, endedBy, actor) {
    const c = { ...request.campaign, status: "closing", decisionDueAt: null, endedAt: now, endedBy };
    const saved = await saveCampaign(request, c);
    if (!saved) return null;
    await recordCampaign(saved, "v2_campaign_end", actor, now, { endedBy });
    for (const card of await cardsOf(saved)) {
      await changeCard(card._id, (lc) => sm.endForCampaign(lc, now), "v2_campaign_ended", now);
    }
    for (const u of await repo.listUnitsOfRequest(saved._id)) if (u.offerUntil) await repo.updateUnit(u._id, { offerUntil: null });
    return (await maybeFinalize(saved._id, now)) || (await repo.getRequest(saved._id));
  }

  /**
   * The seeker is deleting the account. First every campaign stops (no replacement offer,
   * reminder or check-in any more); the caller then ends the open cards as Account Closed,
   * and `finish` gives the campaigns their final status.
   */
  async function closeCampaignsOfAccount(seekerUserId, now) {
    const ids = [];
    for (const found of await repo.listOpenCampaignsOfSeeker(seekerUserId)) {
      for (let i = 0; i < 3; i += 1) {
        const request = await repo.getRequest(found._id);
        if (!request || isFinalCampaign(request.campaign)) break;
        const saved = await saveCampaign(request, { ...request.campaign, status: "closing", decisionDueAt: null, endedAt: now, endedBy: "account_closed" });
        if (!saved) continue;
        await recordCampaign(saved, "v2_campaign_end", { role: "system" }, now, { endedBy: "account_closed" });
        for (const u of await repo.listUnitsOfRequest(saved._id)) if (u.offerUntil) await repo.updateUnit(u._id, { offerUntil: null });
        ids.push(saved._id);
        break;
      }
    }
    return { finish: async () => { for (const id of ids) await maybeFinalize(id, now); } };
  }

  /** T-39 and "all Units completed": the final campaign status. Returns the request when it became final. */
  async function maybeFinalize(requestId, now) {
    for (let i = 0; i < 3; i += 1) {
      const request = await repo.getRequest(requestId);
      const c = request && request.campaign;
      if (!c || isFinalCampaign(c)) return null;
      const units = (await repo.listUnitsOfRequest(request._id)).filter((u) => u.state !== "removed");
      const completed = units.filter((u) => u.state === "filled").length;
      const open = await cardsOf(request);
      let status = null;
      if (completed >= units.length && units.length > 0) status = "fulfilled";
      else if (c.status === "closing" && !open.some((x) => sm.isCommitted(x.lc))) status = finalStatusOf(completed, units.length);
      if (!status) {
        if (c.completedUnits !== completed) await saveCampaign(request, { ...c, completedUnits: completed });
        return null;
      }
      const saved = await saveCampaign(request, { ...c, status, completedUnits: completed, finalAt: now, decisionDueAt: null });
      if (!saved) continue;
      await recordCampaign(saved, "v2_campaign_final", { role: "system" }, now, { status, completed, total: units.length });
      // A fulfilled campaign may still have open cards (e.g. a held one): they end.
      for (const card of open) await changeCard(card._id, (lc) => sm.endForCampaign(lc, now), "v2_campaign_ended", now);
      await notifySeeker(saved, `campaign_${status}`, "final");
      return saved;
    }
    return null;
  }

  /**
   * After any change to one of the campaign's cards (called by the service):
   *  - an ending that reopens the Unit starts the 12h guided offer (FD 11.3);
   *  - a completion may fulfil the campaign; the last committed card may finish a
   *    Closing campaign (T-39);
   *  - a card that becomes active while the seeker decides is frozen (T-35).
   */
  async function onCardChanged(card, now) {
    if (!card || !card.lc || card.lc.method !== "streak") return;
    const request = await repo.getRequest(card.lc.parentRequestId);
    const c = request && request.campaign;
    if (!c || isFinalCampaign(c)) return;
    if (sm.isFinal(card.lc)) {
      const status = card.lc.final.status;
      const removed = card.lc.final.cause === "adjust_units";
      if (!NOT_REOPENING.has(status) && !removed && c.status === "active") {
        const unit = await repo.getUnit(card.lc.unitId);
        if (unit && unit.state !== "filled" && unit.state !== "removed" && !(await repo.listOpenCardsOfUnit(unit._id, null)).length) {
          await repo.updateUnit(unit._id, { offerUntil: new Date(ms(now) + T.REPLACEMENT_OFFER) });
          await notifySeeker(request, "unit_reopened", `${card._id}`);
        }
      }
      await maybeFinalize(request._id, now);
      return;
    }
    if (c.status === "awaiting_decision") {
      await changeCard(card._id, (lc) => sm.freezeForDecision(lc, now, c.decisionDueAt), "v2_campaign_frozen", now);
    }
  }

  // ---------------------------------------------------------------- seeker actions
  const ACTIONS = new Set(["extend", "make_unlimited", "end_campaign", "adjust_units", "checkin_still_needed", "checkin_no_longer_needed"]);

  async function campaignAction({ userId, requestId, action, body = {} }) {
    const now = clock();
    if (!ACTIONS.has(action)) return err(404, "UNKNOWN_ACTION");
    let request = await getOwnCampaign(userId, requestId);
    if (!request) return err(404, "NOT_FOUND");
    if (body.version != null && Number(body.version) !== (request.version || 0)) return err(409, "REQUEST_CHANGED", { campaign: await campaignView(request, now) });
    // The Campaign Deadline or the 12h decision reached before this tap decides first.
    // Extend, Unlimited, Adjust and End stay valid while the seeker still has to decide.
    if (await settleCampaign(requestId, now)) request = await getOwnCampaign(userId, requestId);
    const c = request.campaign;
    if (!isOpenCampaign(c)) return err(409, "CAMPAIGN_NOT_ACTIVE", { campaign: await campaignView(request, now) });
    const actor = { userId, role: "seeker" };
    const changed = async () => err(409, "REQUEST_CHANGED", { campaign: await campaignView(await repo.getRequest(request._id), clock()) });
    const done = async (extra = {}) => ({ ok: true, status: 200, ...extra, campaign: await campaignView(await repo.getRequest(request._id), clock()) });

    switch (action) {
      case "extend": {
        // T-36 / Q-STK-8: +1, +2 or +3 days from the later of the CD and now
        const days = Number(body.days);
        if (!EXTEND_DAYS.includes(days)) return err(400, "INVALID_EXTENSION");
        if (c.unlimited) return err(409, "CAMPAIGN_UNLIMITED");
        const cd = timers.extendedDeadline(c.cd, now, days);
        const saved = await saveCampaign(request, { ...c, status: "active", cd, decisionDueAt: null });
        if (!saved) return changed();
        await recordCampaign(saved, "v2_campaign_extend", actor, now, { days, cd: iso(cd) });
        const renewed = await renewCards(saved, now, { cd, unlimited: false });
        return done({ renewed });
      }
      case "make_unlimited": {
        if (c.unlimited) return err(409, "CAMPAIGN_UNLIMITED");
        const saved = await saveCampaign(request, { ...c, status: "active", cd: null, unlimited: true, decisionDueAt: null, checkIn: { nextAt: new Date(ms(now) + T.CHECKIN_EVERY), promptedAt: null, prompts: 0 } });
        if (!saved) return changed();
        await recordCampaign(saved, "v2_campaign_unlimited", actor, now);
        const renewed = await renewCards(saved, now, { cd: null, unlimited: true });
        return done({ renewed });
      }
      case "checkin_still_needed": {
        if (!c.unlimited || !(c.checkIn && c.checkIn.promptedAt)) return err(409, "REQUEST_CHANGED");
        const saved = await saveCampaign(request, { ...c, checkIn: { nextAt: new Date(ms(now) + T.CHECKIN_EVERY), promptedAt: null, prompts: 0 } });
        if (!saved) return changed();
        await recordCampaign(saved, "v2_campaign_checkin", actor, now);
        return done();
      }
      case "checkin_no_longer_needed":
      case "end_campaign": {
        const ended = await endCampaign(request, now, "seeker", actor);
        if (!ended) return changed();
        return done();
      }
      case "adjust_units":
        return adjustUnits(request, body, now, actor, changed, done);
      default:
        return err(404, "UNKNOWN_ACTION");
    }
  }

  /**
   * Adjust Units (FD 11.4, H.6): `add` new open Units (not with less than 12h to the
   * CD), or `remove` the listed Units that are open or whose card is Pending or
   * Accepted. The total, completed Units included, stays between 2 and 20.
   */
  async function adjustUnits(request, body, now, actor, changed, done) {
    const c = request.campaign;
    const add = body.add == null ? 0 : Number(body.add);
    const removeIds = Array.isArray(body.remove) ? [...new Set(body.remove.map(String))] : [];
    if (!Number.isInteger(add) || add < 0 || (add > 0 && removeIds.length) || (!add && !removeIds.length)) return err(400, "INVALID_ADJUSTMENT");
    const units = (await repo.listUnitsOfRequest(request._id)).filter((u) => u.state !== "removed");
    const total = units.length + add - removeIds.length;
    if (total < MIN_UNITS || total > MAX_UNITS) return err(400, "INVALID_UNITS");

    if (add) {
      if (!c.unlimited && (!c.cd || ms(c.cd) - ms(now) < T.ADJUST_MIN_BEFORE_CD)) return err(409, "ADJUST_NEEDS_12H");
      const saved = await saveCampaign(request, c, { unitsTotal: total });
      if (!saved) return changed();
      const next = Math.max(-1, ...units.map((u) => u.index), ...(await repo.listUnitsOfRequest(request._id)).map((u) => u.index)) + 1;
      const created = [];
      for (let i = 0; i < add; i += 1) created.push(String((await repo.createUnit({ requestId: request._id, index: next + i }))._id));
      await recordCampaign(saved, "v2_campaign_units_added", actor, now, { add, total });
      return done({ addedUnitIds: created });
    }

    // Removal: every listed Unit must be removable, or nothing changes.
    const plan = [];
    for (const id of removeIds) {
      const u = units.find((x) => sameId(x._id, id));
      if (!u) return err(404, "NOT_FOUND");
      if (u.state === "filled") return err(409, "UNIT_NOT_REMOVABLE", { unitId: id });
      const open = await repo.listOpenCardsOfUnit(u._id, null);
      if (open.some((x) => sm.isCommitted(x.lc))) return err(409, "UNIT_NOT_REMOVABLE", { unitId: id });
      plan.push({ unit: u, open });
    }
    const saved = await saveCampaign(request, c, { unitsTotal: total });
    if (!saved) return changed();
    const removed = [];
    for (const { unit, open } of plan) {
      for (const card of open) await changeCard(card._id, (lc) => sm.removeForAdjust(lc, now), "v2_campaign_unit_removed", now);
      // Its donor chose the seeker in this very moment: a committed Unit is never removed
      if ((await repo.listOpenCardsOfUnit(unit._id, null)).length) continue;
      await repo.updateUnit(unit._id, { state: "removed", removedAt: now, offerUntil: null });
      removed.push(String(unit._id));
    }
    const kept = removeIds.length - removed.length;
    for (let i = 0; kept && i < 3; i += 1) {
      const fresh = await repo.getRequest(request._id);
      if (await repo.casRequest(fresh._id, fresh.version || 0, { unitsTotal: total + kept })) break;
    }
    await recordCampaign(saved, "v2_campaign_units_removed", actor, now, { removed, total: total + kept });
    await maybeFinalize(request._id, now);
    if (!removed.length) return changed();
    return done({ removedUnitIds: removed });
  }

  // ---------------------------------------------------------------- worker (T-35, T-37, check-in)
  async function runCampaignTrigger(requestId) {
    const now = clock();
    const request = await repo.getRequest(requestId);
    const c = request && request.campaign;
    if (!c) return { ok: false, code: "NOT_FOUND" };
    const trigger = campaignDue(c, now);
    if (!trigger) {
      // Keep the worker's pointer honest (e.g. after a final status)
      if (ms(c.nextAt) !== ms(nextAtOf(c))) await saveCampaign(request, c);
      return { ok: true, trigger: null };
    }
    const sys = { role: "system" };
    switch (trigger) {
      case "cd_reached": {
        // T-35: Awaiting Your Decision for 12h from the CD; Pending and Accepted cards freeze
        // (a worker that ran late still gives the seeker a full window)
        const fromCd = ms(c.cd) + T.CAMPAIGN_DECISION;
        const decisionDueAt = new Date(fromCd > ms(now) ? fromCd : ms(now) + T.CAMPAIGN_DECISION);
        const saved = await saveCampaign(request, { ...c, status: "awaiting_decision", decisionDueAt });
        if (!saved) return { ok: false, code: "REQUEST_CHANGED" };
        await recordCampaign(saved, "v2_campaign_cd_reached", sys, now, { decisionDueAt: iso(decisionDueAt) });
        for (const card of await cardsOf(saved)) await changeCard(card._id, (lc) => sm.freezeForDecision(lc, now, decisionDueAt), "v2_campaign_frozen", now);
        await notifySeeker(saved, "campaign_decision", ms(c.cd));
        return { ok: true, trigger };
      }
      case "decision_lapse": // T-37: no answer in 12h = End Campaign (Q-STK-10)
      case "checkin_unanswered": {
        const ended = await endCampaign(request, now, trigger === "decision_lapse" ? "no_answer" : "checkin", sys);
        return ended ? { ok: true, trigger } : { ok: false, code: "REQUEST_CHANGED" };
      }
      case "checkin_prompt":
      case "checkin_second_prompt": {
        const prompts = trigger === "checkin_prompt" ? 1 : 2;
        const saved = await saveCampaign(request, { ...c, checkIn: { ...(c.checkIn || {}), promptedAt: now, prompts } });
        if (!saved) return { ok: false, code: "REQUEST_CHANGED" };
        await recordCampaign(saved, `v2_campaign_${trigger}`, sys, now);
        await notifySeeker(saved, prompts === 1 ? "campaign_checkin" : "campaign_checkin_second", ms(now));
        return { ok: true, trigger };
      }
      default:
        return { ok: false, code: "UNKNOWN_TRIGGER" };
    }
  }

  /** Card view extra: "Unit n of N · campaign" (E, G.5). */
  async function cardCampaignInfo(card, request) {
    if (!request || request.method !== "streak" || !request.campaign) return null;
    const units = (await repo.listUnitsOfRequest(request._id)).filter((u) => u.state !== "removed").sort((a, b) => a.index - b.index);
    const n = units.findIndex((u) => sameId(u._id, card.lc.unitId));
    return {
      requestId: String(request._id),
      status: request.campaign.status,
      unitNumber: n >= 0 ? n + 1 : null,
      unitsTotal: units.length,
      cd: request.campaign.unlimited ? null : iso(request.campaign.cd),
      unlimited: !!request.campaign.unlimited,
      decisionDueAt: request.campaign.status === "awaiting_decision" ? iso(request.campaign.decisionDueAt) : null,
    };
  }

  return {
    createStreakRequest,
    getCampaign,
    settleCampaign,
    closeCampaignsOfAccount,
    campaignItems,
    campaignAction,
    findAnotherDonor,
    suggestDonors,
    runCampaignTrigger,
    onCardChanged,
    cardCampaignInfo,
    campaignView,
  };
}

module.exports = { createCampaignHandlers, campaignDue, nextAtOf, finalStatusOf, MIN_UNITS, MAX_UNITS, EXTEND_DAYS };
