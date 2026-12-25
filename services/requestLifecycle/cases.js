// Admin handling of Needs Attention and donation failures (FD 12, 13; T-30 to T-32;
// Implementation Readiness Phase 3). Created by the lifecycle service, which hands in
// its helpers, so a case outcome runs through the same compare-and-set, history,
// effects and notifications as every other card change.
//
// Rules carried here (FD 13):
//  - One case per Needs Attention card, opened by the engine (never by hand).
//  - The assigned Admin records contact attempts and the outcome. Completed
//    (Admin-verified) needs both parties confirming or reliable evidence; Donation
//    Not Completed needs both parties confirming or strong evidence; otherwise the
//    outcome is Closed - Unverified. One party's word alone is never enough.
//  - Appeal: one per party per case, within 7 days of the outcome, decided by a
//    different Admin; the first decision stands meanwhile.
//  - Non-cooperation restriction: 7 days from closure, only for a party recorded as
//    silent in a case that ended Closed - Unverified, and only when the Admin applies
//    it. An Admin can lift it; the party can appeal it once (to a different Admin).
//  - Evidence: private storage; only the assigned Admin, the appeal Admin and
//    supervisors open files, and every opening is logged. Parties never see each
//    other's files. Files are deleted 12 months after final closure, paused while the
//    case or an appeal is open or a legal hold is set.
const sm = require("./stateMachine");
const { FINAL, STAGE } = require("./statuses");
const { T } = require("./timers");

const RETENTION_MS = 365 * 24 * 3600 * 1000;
const NOTE_MAX = 2000;
const SIGNED_URL_TTL_S = 5 * 60;
const PARTIES = ["seeker", "donor"];

const err = (status, code, extra = {}) => ({ ok: false, status, code, ...extra });
const str = (v) => (v == null ? "" : String(v).trim());
const sameId = (a, b) => a != null && b != null && String(a) === String(b);
const iso = (d) => (d ? new Date(d).toISOString() : null);

const BASIS = Object.freeze({
  [FINAL.COMPLETED_ADMIN_VERIFIED]: ["both_confirmed", "reliable_evidence"],
  [FINAL.DONATION_NOT_COMPLETED]: ["both_confirmed", "strong_evidence"],
  [FINAL.CLOSED_UNVERIFIED]: ["unverified"],
});

/**
 * Is this outcome allowed on these facts? positions: each party's account
 * ("happened" | "not_happened" | null); tiers: tiers of the case's evidence.
 */
function checkBasis(outcome, basis, positions, tiers) {
  if (!BASIS[outcome]) return err(400, "UNKNOWN_OUTCOME");
  if (!BASIS[outcome].includes(basis)) return err(400, "BASIS_NOT_ALLOWED");
  if (basis === "both_confirmed") {
    const want = outcome === FINAL.COMPLETED_ADMIN_VERIFIED ? "happened" : "not_happened";
    if (positions.seeker !== want || positions.donor !== want) return err(409, "PARTIES_DO_NOT_CONFIRM");
  }
  if (basis === "strong_evidence" && !tiers.includes("strong")) return err(409, "STRONG_EVIDENCE_REQUIRED");
  if (basis === "reliable_evidence" && !tiers.some((t) => t === "strong" || t === "supporting")) return err(409, "EVIDENCE_REQUIRED");
  return { ok: true };
}

/**
 * A party is silent when every contact attempt went unanswered and they never gave
 * their account of the donation. A failure report and the answer to one are an
 * account, like a statement in Needs Attention (sm.positions): someone who told the
 * app what happened is not Silent, so no non-cooperation restriction applies.
 */
function silentParties(caseDoc, lc) {
  const account = sm.positions(lc);
  return PARTIES.filter((p) => {
    const tries = (caseDoc.contacts || []).filter((c) => c.party === p);
    return tries.length > 0 && tries.every((c) => c.result === "no_response") && account[p] == null;
  });
}

function createCaseHandlers({ repo, storage, onDonorChange = () => {}, clock, notify, record, applyEffects, stamp, roleOf }) {
  // ------------------------------------------------------------ helpers
  const appealDeadline = (c) => (c.outcome && c.outcome.decidedAt ? new Date(new Date(c.outcome.decidedAt).getTime() + T.APPEAL_WINDOW) : null);
  const hasPendingAppeal = (c) => (c.appeals || []).some((a) => a.status === "pending");
  const retainFrom = (c, now) => (c.status === "closed" && !hasPendingAppeal(c) ? new Date(new Date(now).getTime() + RETENTION_MS) : null);

  /** What this Admin may do on this case: assigned, appeal, supervisor (or null). */
  function capacityOf(admin, c) {
    if (admin.supervisor) return "supervisor";
    if (sameId(c.assignedAdminId, admin.id)) return "assigned";
    if ((c.appeals || []).some((a) => a.status === "pending") && !sameId(c.outcome && c.outcome.decidedBy, admin.id)) return "appeal";
    if ((c.appeals || []).some((a) => sameId(a.decidedBy, admin.id))) return "appeal";
    return null;
  }

  async function caseEvent(c, type, adminId, now, data = {}) {
    await repo.appendEvent({
      requestId: c.cardId,
      type,
      actorUserId: adminId || null,
      actorRole: adminId ? "admin" : "system",
      at: now,
      data,
      eventKey: `v2:${c.cardId}:case:${type}:${new Date(now).getTime()}:${(c.version || 0) + 1}`,
    });
  }

  /** Runs an Admin transition on the card (T-32, appeal) through CAS, history and effects. */
  async function adminTransition(cardId, adminId, apply, type, data = {}) {
    const now = clock();
    const card = await repo.getCard(cardId);
    if (!card) return err(404, "NOT_FOUND");
    const r = apply(card.lc, now);
    if (!r.ok) return r;
    r.lc.final = { ...r.lc.final, byUserId: null };
    const saved = await repo.casCard(card._id, card.lc.version || 0, stamp(r.lc));
    if (!saved) return err(409, "REQUEST_CHANGED");
    await record(saved, type, { userId: adminId, role: "admin" }, now, { ...data, final: saved.lc.final && saved.lc.final.status });
    await applyEffects(saved, r.effects, now);
    return { ok: true, card: saved };
  }

  /**
   * Writes a case after its card has already changed. A contact or a file recorded in the
   * same moment moves the version on; the outcome must still be stored, so it is retried.
   */
  async function saveCase(caseId, setOf) {
    for (let i = 0; i < 5; i += 1) {
      const c = await repo.getCase(caseId);
      const saved = c && (await repo.updateCase(c._id, c.version, setOf(c)));
      if (saved) return saved;
    }
    throw new Error("The case could not be saved");
  }

  // ------------------------------------------------------------ engine side
  /** T-30, T-31: the card entered Needs Attention. Idempotent per card. */
  async function openCase(card, reason, now) {
    const donor = await repo.getDonor(card.donorId);
    return repo.createCaseOnce({
      cardId: card._id,
      requestId: card.lc.parentRequestId,
      seekerUserId: card.seekerId,
      donorId: card.donorId,
      donorUserId: donor ? donor.userId : null,
      reason,
      status: "open",
      openedAt: now,
      lastActivityAt: now,
    });
  }

  async function touch(card, now) {
    const c = await repo.getCaseByCard(card._id);
    if (c) await repo.updateCase(c._id, c.version, { lastActivityAt: now });
  }

  // ------------------------------------------------------------ party side
  /** The case part of a party's card view (G.7, G.8). */
  async function partyCaseInfo(card, role, now) {
    const lc = card.lc || {};
    const inCase = lc.stage === STAGE.NEEDS_ATTENTION || (lc.final && lc.final.byKind === "admin");
    if (!inCase) return null;
    const c = await repo.getCaseByCard(card._id);
    if (!c) return null;
    const deadline = appealDeadline(c);
    const mine = (c.appeals || []).find((a) => a.role === role) || null;
    const userId = role === "seeker" ? c.seekerUserId : c.donorUserId;
    const restriction = c.status === "closed" ? await repo.getRestrictionOfCase(c._id, role) : null;
    return {
      status: c.status,
      outcome: c.outcome && c.outcome.status ? { status: c.outcome.status, at: iso(c.outcome.decidedAt), appealedFrom: (lc.final && lc.final.appealedFrom) || null } : null,
      appeal: {
        deadline: iso(deadline),
        canAppeal: !!deadline && !mine && new Date(now) < deadline && !!userId,
        mine: mine ? { status: mine.status, at: iso(mine.at), decidedAt: iso(mine.decidedAt) } : null,
      },
      myStatement: (() => {
        const s = (lc.statements || []).find((x) => x.role === role);
        return s ? { kind: s.kind, via: s.via, details: s.details || "", at: iso(s.at) } : null;
      })(),
      otherStatementGiven: (lc.statements || []).some((x) => x.role !== role),
      restriction: restriction
        ? {
            id: String(restriction._id),
            until: iso(restriction.until),
            active: !restriction.liftedAt && new Date(restriction.until) > new Date(now),
            appeal: restriction.appeal && restriction.appeal.status ? { status: restriction.appeal.status } : null,
          }
        : null,
    };
  }

  async function partyContext(userId, cardId) {
    const card = await repo.getCard(cardId);
    if (!card) return { error: err(404, "NOT_FOUND") };
    const role = await roleOf(card, userId);
    if (!role) return { error: err(404, "NOT_FOUND") };
    const c = await repo.getCaseByCard(card._id);
    return { card, role, c };
  }

  /** A party adds a file: with a Needs Attention statement, or with their appeal. */
  async function addPartyEvidence({ userId, cardId, file, note = "" }) {
    const now = clock();
    const { card, role, c, error } = await partyContext(userId, cardId);
    if (error) return error;
    if (!c) return err(409, "NO_CASE");
    const mine = (c.appeals || []).find((a) => a.role === role && a.status === "pending");
    const stage = card.lc.stage === STAGE.NEEDS_ATTENTION ? "statement" : mine ? "appeal" : null;
    if (!stage) return err(409, "EVIDENCE_CLOSED");
    if (!file || !storage) return err(400, "FILE_REQUIRED");
    const count = await repo.countEvidence(c._id, role);
    if (count >= 5) return err(409, "EVIDENCE_LIMIT");
    const stored = await storage.save(file, `case_${c._id}`);
    const ev = await repo.addEvidence({ caseId: c._id, cardId: card._id, byRole: role, byUserId: userId, stage, note: str(note).slice(0, NOTE_MAX), mimeType: stored.mimeType, bytes: stored.bytes, storage: stored.storage });
    await repo.updateCase(c._id, c.version, { lastActivityAt: now });
    await caseEvent(c, "v2_case_evidence", null, now, { by: role, stage });
    return { ok: true, status: 201, evidenceId: String(ev._id) };
  }

  /** Appeal of the Admin outcome (G.8, Q-ADM-5): once per party, within 7 days. */
  async function appealOutcome({ userId, cardId, body = {} }) {
    const now = clock();
    const { role, c, error } = await partyContext(userId, cardId);
    if (error) return error;
    if (!c || !c.outcome || !c.outcome.status) return err(409, "NOT_APPEALABLE");
    if ((c.appeals || []).some((a) => a.role === role)) return err(409, "APPEAL_GIVEN");
    const deadline = appealDeadline(c);
    if (!deadline || new Date(now) >= deadline) return err(409, "APPEAL_WINDOW_ENDED", { deadline: iso(deadline) });
    const reason = str(body.reason);
    if (!reason) return err(400, "REASON_REQUIRED");
    const saved = await repo.pushAppeal(c._id, role, { role, userId, at: now, reason: reason.slice(0, NOTE_MAX), status: "pending" });
    if (!saved) return err(409, "APPEAL_GIVEN");
    // Retention pauses while an appeal is open
    await repo.updateCase(saved._id, saved.version, { retainUntil: null, lastActivityAt: now });
    await caseEvent(saved, "v2_case_appeal", null, now, { by: role });
    return { ok: true, status: 201 };
  }

  /** Appeal of a non-cooperation restriction (one per restriction). */
  async function appealRestriction({ userId, restrictionId, body = {} }) {
    const now = clock();
    const r = await repo.getRestriction(restrictionId);
    if (!r || !sameId(r.userId, userId)) return err(404, "NOT_FOUND");
    if (r.liftedAt || new Date(r.until) <= new Date(now)) return err(409, "RESTRICTION_ENDED");
    if (r.appeal && r.appeal.status) return err(409, "APPEAL_GIVEN");
    const reason = str(body.reason);
    if (!reason) return err(400, "REASON_REQUIRED");
    const ok = await repo.updateRestriction(r._id, { "appeal.status": null }, { appeal: { at: now, reason: reason.slice(0, NOTE_MAX), status: "pending" } });
    return ok ? { ok: true, status: 201 } : err(409, "APPEAL_GIVEN");
  }

  /** The user's restrictions that are in force now (Home and the request screens). */
  async function myRestrictions({ userId }) {
    const now = clock();
    const list = await repo.listActiveRestrictions(userId, now);
    return {
      ok: true,
      status: 200,
      restrictions: list.map((r) => ({ id: String(r._id), role: r.role, until: iso(r.until), appeal: r.appeal && r.appeal.status ? { status: r.appeal.status } : null })),
    };
  }

  // ------------------------------------------------------------ Admin side
  async function loadCase(caseId) {
    const c = await repo.getCase(caseId);
    if (!c) return { error: err(404, "NOT_FOUND") };
    const card = await repo.getCard(c.cardId);
    if (!card) return { error: err(404, "NOT_FOUND") };
    return { c, card };
  }

  async function caseDetail(admin, caseId) {
    const { c, card, error } = await loadCase(caseId);
    if (error) return error;
    const evidence = await repo.listEvidence(c._id);
    const restrictions = await repo.listRestrictionsOfCase(c._id);
    const capacity = capacityOf(admin, c);
    const positions = sm.positions(card.lc);
    return {
      ok: true,
      status: 200,
      case: c,
      card,
      positions,
      statements: card.lc.statements || [],
      failure: card.lc.failure || null,
      silent: silentParties(c, card.lc),
      appealDeadline: iso(appealDeadline(c)),
      capacity,
      canDecide: c.status === "open" && card.lc.stage === STAGE.NEEDS_ATTENTION && (capacity === "assigned" || capacity === "supervisor"),
      // File names and tiers only; files open through openEvidence (logged)
      evidence: evidence.map((e) => ({ id: String(e._id), byRole: e.byRole, stage: e.stage, tier: e.tier, note: e.note, mimeType: e.mimeType, bytes: e.bytes, at: iso(e.createdAt), deleted: !!e.deletedAt })),
      evidenceAccess: capacity ? await repo.listEvidenceAccess(c._id) : [],
      restrictions,
    };
  }

  async function assign(admin, caseId, { adminId = null } = {}) {
    const now = clock();
    const { c, error } = await loadCase(caseId);
    if (error) return error;
    if (c.status !== "open") return err(409, "CASE_CLOSED");
    const to = adminId || admin.id;
    // Taking a free case is open to case handlers; moving someone else's needs a supervisor
    if (c.assignedAdminId && !sameId(c.assignedAdminId, admin.id) && !admin.supervisor) return err(403, "ASSIGNED_TO_OTHER");
    if (!sameId(to, admin.id) && !admin.supervisor) return err(403, "SUPERVISOR_ONLY");
    const saved = await repo.updateCase(c._id, c.version, { assignedAdminId: to, assignedAt: now, lastActivityAt: now });
    if (!saved) return err(409, "CASE_CHANGED");
    await caseEvent(c, "v2_case_assigned", admin.id, now, { to: String(to) });
    return { ok: true, status: 200, case: saved };
  }

  async function logContact(admin, caseId, body = {}) {
    const now = clock();
    const { c, error } = await loadCase(caseId);
    if (error) return error;
    if (c.status !== "open") return err(409, "CASE_CLOSED");
    const cap = capacityOf(admin, c);
    if (cap !== "assigned" && cap !== "supervisor") return err(403, "NOT_ASSIGNED");
    const party = str(body.party);
    const method = str(body.method);
    const result = str(body.result);
    if (!PARTIES.includes(party)) return err(400, "PARTY_REQUIRED");
    if (!["call", "chat", "sms", "email", "other"].includes(method)) return err(400, "METHOD_REQUIRED");
    if (!["reached", "no_response"].includes(result)) return err(400, "RESULT_REQUIRED");
    const saved = await repo.pushContact(c._id, c.version, { adminId: admin.id, at: now, party, method, result, note: str(body.note).slice(0, NOTE_MAX) });
    if (!saved) return err(409, "CASE_CHANGED");
    await caseEvent(c, "v2_case_contact", admin.id, now, { party, result });
    return { ok: true, status: 201, case: saved };
  }

  async function addAdminEvidence(admin, caseId, { file, note = "", tier = null }) {
    const now = clock();
    const { c, card, error } = await loadCase(caseId);
    if (error) return error;
    if (!capacityOf(admin, c)) return err(403, "NOT_ASSIGNED");
    if (!file || !storage) return err(400, "FILE_REQUIRED");
    if (tier && !["strong", "supporting"].includes(tier)) return err(400, "BAD_TIER");
    const stored = await storage.save(file, `case_${c._id}`);
    const ev = await repo.addEvidence({ caseId: c._id, cardId: card._id, byRole: "admin", byUserId: admin.id, stage: "admin", tier: tier || null, note: str(note).slice(0, NOTE_MAX), mimeType: stored.mimeType, bytes: stored.bytes, storage: stored.storage });
    await caseEvent(c, "v2_case_evidence", admin.id, now, { by: "admin" });
    return { ok: true, status: 201, evidenceId: String(ev._id) };
  }

  /** The reviewing Admin sets an item's tier: Strong (facility record) or Supporting. */
  async function setEvidenceTier(admin, caseId, evidenceId, { tier }, ip = "") {
    const now = clock();
    const { c, error } = await loadCase(caseId);
    if (error) return error;
    const capacity = capacityOf(admin, c);
    if (!capacity) return err(403, "NOT_ASSIGNED");
    if (![null, "strong", "supporting"].includes(tier == null ? null : tier)) return err(400, "BAD_TIER");
    const ev = await repo.getEvidence(evidenceId);
    if (!ev || !sameId(ev.caseId, c._id)) return err(404, "NOT_FOUND");
    await repo.setEvidence(ev._id, { tier: tier || null });
    await repo.logEvidenceAccess({ evidenceId: ev._id, caseId: c._id, adminId: admin.id, capacity, action: "tier", at: now, ip });
    return { ok: true, status: 200 };
  }

  /** Opens one file: a short-lived signed link, issued only to those allowed, always logged. */
  async function openEvidence(admin, caseId, evidenceId, ip = "") {
    const now = clock();
    const { c, error } = await loadCase(caseId);
    if (error) return error;
    const capacity = capacityOf(admin, c);
    if (!capacity) return err(403, "EVIDENCE_ACCESS_DENIED");
    const ev = await repo.getEvidence(evidenceId);
    if (!ev || !sameId(ev.caseId, c._id)) return err(404, "NOT_FOUND");
    if (ev.deletedAt) return err(410, "EVIDENCE_DELETED");
    await repo.logEvidenceAccess({ evidenceId: ev._id, caseId: c._id, adminId: admin.id, capacity, action: "view", at: now, ip });
    const url = await storage.signedUrl(ev.storage, SIGNED_URL_TTL_S);
    return { ok: true, status: 200, url, expiresInSeconds: SIGNED_URL_TTL_S, mimeType: ev.mimeType };
  }

  /** T-32: the assigned Admin records the outcome; optional restriction of silent parties. */
  async function decide(admin, caseId, body = {}) {
    const now = clock();
    const { c, card, error } = await loadCase(caseId);
    if (error) return error;
    if (c.status !== "open") return err(409, "CASE_CLOSED");
    const cap = capacityOf(admin, c);
    if (cap !== "assigned" && cap !== "supervisor") return err(403, "NOT_ASSIGNED");
    if (card.lc.stage !== STAGE.NEEDS_ATTENTION) return err(409, "NOT_NEEDS_ATTENTION");
    const outcome = str(body.outcome);
    const basis = str(body.basis);
    const tiers = (await repo.listEvidence(c._id)).filter((e) => !e.deletedAt).map((e) => e.tier);
    const okBasis = checkBasis(outcome, basis, sm.positions(card.lc), tiers);
    if (!okBasis.ok) return okBasis;
    let verifiedDonationDate = null;
    if (outcome === FINAL.COMPLETED_ADMIN_VERIFIED && body.verifiedDonationDate) {
      verifiedDonationDate = new Date(body.verifiedDonationDate);
      if (Number.isNaN(verifiedDonationDate.getTime()) || verifiedDonationDate > now) return err(400, "BAD_DONATION_DATE");
    }
    const restrict = Array.isArray(body.restrict) ? [...new Set(body.restrict.map(String))] : [];
    if (restrict.length) {
      if (outcome !== FINAL.CLOSED_UNVERIFIED) return err(409, "RESTRICTION_NOT_ALLOWED");
      const silent = silentParties(c, card.lc);
      if (!restrict.every((r) => silent.includes(r))) return err(409, "PARTY_NOT_SILENT", { silent });
    }
    const note = str(body.note).slice(0, NOTE_MAX);

    const t = await adminTransition(card._id, admin.id, (lc, at) => sm.adminOutcome(lc, outcome, at, { verifiedDonationDate }), "v2_admin_outcome", { basis });
    if (!t.ok) return t;
    const closed = await saveCase(c._id, (latest) => ({
      status: "closed",
      closedAt: now,
      lastActivityAt: now,
      outcome: { status: outcome, basis, verifiedDonationDate, note, decidedBy: admin.id, decidedAt: now },
      restrictedRoles: restrict,
      retainUntil: latest.legalHold ? null : new Date(now.getTime() + RETENTION_MS),
    }));
    for (const role of restrict) await restrictParty(admin, closed, role, now, t.card);
    return { ok: true, status: 200, case: closed, card: t.card };
  }

  async function restrictParty(admin, c, role, now, card) {
    const userId = role === "seeker" ? c.seekerUserId : c.donorUserId;
    if (!userId) return;
    const until = new Date(now.getTime() + T.RESTRICTION);
    await repo.createRestriction({ userId, role, donorId: role === "donor" ? c.donorId : null, caseId: c._id, from: now, until, createdBy: admin.id });
    if (role === "donor") await repo.setDonorRestriction(c.donorId, until);
    await notify(card, "restriction_applied", `r_${role}`, { to: role });
  }

  /** A different Admin decides a pending appeal: uphold, or change the outcome. */
  async function decideAppeal(admin, caseId, appealId, body = {}) {
    const now = clock();
    const { c, card, error } = await loadCase(caseId);
    if (error) return error;
    const a = (c.appeals || []).find((x) => String(x._id) === String(appealId));
    if (!a) return err(404, "NOT_FOUND");
    if (a.status !== "pending") return err(409, "APPEAL_DECIDED");
    if (sameId(c.outcome && c.outcome.decidedBy, admin.id)) return err(403, "DIFFERENT_ADMIN_REQUIRED");
    const decision = str(body.decision);
    const note = str(body.note).slice(0, NOTE_MAX);
    let newOutcome = null;
    if (decision === "change") {
      newOutcome = str(body.outcome);
      const tiers = (await repo.listEvidence(c._id)).filter((e) => !e.deletedAt).map((e) => e.tier);
      const okBasis = checkBasis(newOutcome, str(body.basis), sm.positions(card.lc), tiers);
      if (!okBasis.ok) return okBasis;
      const verifiedDonationDate = body.verifiedDonationDate ? new Date(body.verifiedDonationDate) : null;
      const t = await adminTransition(card._id, admin.id, (lc, at) => sm.appealChange(lc, newOutcome, at, { verifiedDonationDate }), "v2_appeal_changed", { from: c.outcome.status });
      if (!t.ok) return t;
      // A changed outcome away from Closed - Unverified lifts its restrictions
      if (newOutcome !== FINAL.CLOSED_UNVERIFIED) {
        for (const r of await repo.listRestrictionsOfCase(c._id)) if (!r.liftedAt) await lift(admin, r, "appeal_changed_outcome", now);
      }
    } else if (decision !== "uphold") return err(400, "DECISION_REQUIRED");
    await repo.decideAppeal(c._id, a._id, { status: decision === "change" ? "changed" : "upheld", decidedBy: admin.id, decidedAt: now, newOutcome, note });
    const out = await saveCase(c._id, (latest) => ({
      lastActivityAt: now,
      retainUntil: latest.legalHold || hasPendingAppeal(latest) ? null : new Date(now.getTime() + RETENTION_MS),
      ...(newOutcome ? { outcome: { ...(latest.outcome || {}), status: newOutcome } } : {}),
    }));
    if (decision === "uphold") await notify(await repo.getCard(c.cardId), "appeal_upheld", `a_${a.role}`, { to: a.role });
    await caseEvent(c, "v2_case_appeal_decided", admin.id, now, { decision, newOutcome });
    return { ok: true, status: 200, case: out };
  }

  async function lift(admin, r, reason, now) {
    const ok = await repo.updateRestriction(r._id, { liftedAt: null }, { liftedAt: now, liftedBy: admin.id, liftReason: reason });
    if (ok && r.role === "donor") {
      await repo.clearDonorRestriction(r.donorId, now);
      onDonorChange(r.donorId);
    }
    return ok;
  }

  async function liftRestriction(admin, restrictionId, body = {}) {
    const now = clock();
    const r = await repo.getRestriction(restrictionId);
    if (!r) return err(404, "NOT_FOUND");
    if (r.liftedAt) return err(409, "ALREADY_LIFTED");
    await lift(admin, r, str(body.reason).slice(0, NOTE_MAX) || "lifted_by_admin", now);
    const c = await repo.getCase(r.caseId);
    const card = c ? await repo.getCard(c.cardId) : null;
    if (card) await notify(card, "restriction_lifted", `r_${r.role}`, { to: r.role });
    return { ok: true, status: 200 };
  }

  /** Restriction appeal: decided by an Admin other than the one who applied it. */
  async function decideRestrictionAppeal(admin, restrictionId, body = {}) {
    const now = clock();
    const r = await repo.getRestriction(restrictionId);
    if (!r) return err(404, "NOT_FOUND");
    if (!r.appeal || r.appeal.status !== "pending") return err(409, "NO_PENDING_APPEAL");
    if (sameId(r.createdBy, admin.id)) return err(403, "DIFFERENT_ADMIN_REQUIRED");
    const decision = str(body.decision);
    if (!["lift", "uphold"].includes(decision)) return err(400, "DECISION_REQUIRED");
    await repo.updateRestriction(r._id, { "appeal.status": "pending" }, { "appeal.status": decision === "lift" ? "lifted" : "upheld", "appeal.decidedBy": admin.id, "appeal.decidedAt": now });
    if (decision === "lift" && !r.liftedAt) return liftRestriction(admin, restrictionId, { reason: "appeal_accepted" });
    return { ok: true, status: 200 };
  }

  /** Q-ADM-1, Q-ADM-2: lift the Closed - Unverified presumed rest early. */
  async function liftPresumedRest(admin, caseId) {
    const now = clock();
    const { c, card, error } = await loadCase(caseId);
    if (error) return error;
    if (!card.lc.final || card.lc.final.status !== FINAL.CLOSED_UNVERIFIED) return err(409, "NO_PRESUMED_REST");
    const ok = await repo.liftPresumedRest(card.donorId, card._id, now);
    if (!ok) return err(409, "NO_PRESUMED_REST");
    await caseEvent(c, "v2_presumed_rest_lifted", admin.id, now);
    await notify(card, "presumed_rest_lifted", "lift", { to: "donor" });
    return { ok: true, status: 200 };
  }

  /** Supervisors set or clear a legal hold (pauses evidence deletion). */
  async function setLegalHold(admin, caseId, { on }) {
    const now = clock();
    if (!admin.supervisor) return err(403, "SUPERVISOR_ONLY");
    const { c, error } = await loadCase(caseId);
    if (error) return error;
    const set = { legalHold: !!on, lastActivityAt: now };
    set.retainUntil = on ? null : retainFrom(c, now);
    const saved = await repo.updateCase(c._id, c.version, set);
    if (!saved) return err(409, "CASE_CHANGED");
    await caseEvent(c, on ? "v2_case_legal_hold" : "v2_case_legal_hold_cleared", admin.id, now);
    return { ok: true, status: 200, case: saved };
  }

  /** Retention job: delete files of cases whose 12 months have passed (never on hold). */
  async function purgeExpiredEvidence(limit = 50) {
    const now = clock();
    let removed = 0;
    for (const c of await repo.listCasesDueForPurge(now, limit)) {
      if (c.legalHold || c.status !== "closed" || hasPendingAppeal(c)) continue;
      for (const e of await repo.listEvidence(c._id)) {
        if (e.deletedAt) continue;
        try {
          if (storage) await storage.remove(e.storage);
          await repo.setEvidence(e._id, { deletedAt: now });
          removed += 1;
        } catch (_) {
          // left for the next pass
        }
      }
      await repo.updateCase(c._id, c.version, { retainUntil: null });
    }
    return removed;
  }

  return {
    // engine
    openCase,
    touch,
    partyCaseInfo,
    // party
    addPartyEvidence,
    appealOutcome,
    appealRestriction,
    myRestrictions,
    // admin
    caseDetail,
    assign,
    logContact,
    addAdminEvidence,
    setEvidenceTier,
    openEvidence,
    decide,
    decideAppeal,
    liftRestriction,
    decideRestrictionAppeal,
    liftPresumedRest,
    setLegalHold,
    purgeExpiredEvidence,
  };
}

module.exports = { createCaseHandlers, checkBasis, silentParties, BASIS, RETENTION_MS };
