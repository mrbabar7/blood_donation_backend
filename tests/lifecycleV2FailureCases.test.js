// Failure reports (T-28 to T-30), Needs Attention statements, Admin cases with the
// outcome (T-32), appeals, evidence access and retention, and non-cooperation
// restrictions (FD 12, 13). In-memory repository, private-storage stand-in, fake clock.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { FINAL, STAGE } = require("../services/requestLifecycle/statuses");
const { makeWorld, H } = require("./helpers/lifecycleWorld");
const requestability = require("../services/requestLifecycle/requestability");

const DAY = 24;
const act = (w, userId, cardId, action, body) => w.svc.act({ userId, cardId, action, body });
const stored = (w, id) => w.db.cards.find((c) => c._id === id);
const names = (card) => card.allowedActions.map((a) => a.action);
const view = async (w, userId, id) => (await w.svc.getCard({ userId, cardId: id })).card;
async function must(p) {
  const r = await p;
  assert.equal(r.ok, true, `${r.code} ${r.reason || ""}`);
  return r;
}
const A = { id: "adminA", supervisor: false };
const B = { id: "adminB", supervisor: false };
const S = { id: "adminS", supervisor: true };
const pdf = () => ({ buffer: Buffer.from("%PDF-1.4 test"), mimetype: "application/pdf" });

// donor1 started donating for the main seeker; another seeker's card held Donor Busy;
// a second candidate on the same Unit held Unit Being Arranged.
async function startedWorld() {
  const w = makeWorld();
  const d2 = w.addDonor(2);
  const seekerB = w.addSeeker("user-seekerB");
  const main = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+", validity: { hours: 72 } } }));
  const cand = await must(w.svc.addDonor({ seekerUserId: w.seeker, requestId: main.request.id, body: { donorId: d2._id } }));
  const other = await must(w.svc.createSimpleRequest({ seekerUserId: seekerB, body: { donorId: "donor1", bloodGroup: "O+" } }));
  await must(act(w, w.donorUser, main.card.id, "accept"));
  await must(act(w, d2.userId, cand.card.id, "accept"));
  await must(act(w, w.donorUser, main.card.id, "choose"));
  w.advance(1);
  await must(act(w, w.seeker, main.card.id, "confirm_arrangement"));
  w.advance(1);
  await must(act(w, w.donorUser, main.card.id, "donation_started"));
  return { w, d2, seekerB, id: main.card.id, candId: cand.card.id, otherId: other.card.id };
}
async function needsAttention() {
  const x = await startedWorld();
  x.w.advance(72);
  assert.equal((await x.w.svc.runDueTrigger(x.id)).trigger, "d9_lapse");
  x.caseId = x.w.db.cases[0]._id;
  return x;
}

// ------------------------------------------------------------------ T-28 to T-30
test("T-28 a seeker's failure report labels the card and opens a 24h reply window for the donor", async () => {
  const { w, id } = await startedWorld();
  w.advance(2);
  await must(act(w, w.seeker, id, "donation_didnt_happen", { details: "Donor did not come" }));
  const c = stored(w, id).lc;
  assert.equal(c.stage, STAGE.DONATION_STARTED);
  assert.equal(c.label, "failure_reported");
  assert.equal(c.deadline.kind, "fail");
  assert.equal(new Date(c.deadline.at).getTime() - new Date(c.failure.reportedAt).getTime(), 24 * H);
  assert.equal(c.failure.details, "Donor did not come");
  // The reporter has Chat only; the donor agrees or disagrees
  assert.deepEqual(names(await view(w, w.seeker, id)), []);
  assert.deepEqual(names(await view(w, w.donorUser, id)), ["cant_proceed", "i_have_donated"]);
  const dv = await view(w, w.donorUser, id);
  assert.equal(dv.failure.reportedBy, "seeker");
  assert.equal(dv.failure.byMe, false);
  assert.ok(w.db.pushes.some((p) => p.userId === w.donorUser && p.data.event === "failure_reported"));
  assert.ok(!w.db.pushes.some((p) => p.userId === w.seeker && p.data.event === "failure_reported"));
  // The reporter cannot report twice
  assert.equal((await act(w, w.seeker, id, "donation_didnt_happen")).ok, false);
});

test("T-29 the donor agrees: Donation Not Completed, the Lock ends, holds clear, the Unit reopens, the donor stays eligible", async () => {
  const { w, id, otherId, candId } = await startedWorld();
  await must(act(w, w.seeker, id, "donation_didnt_happen"));
  await must(act(w, w.donorUser, id, "cant_proceed"));
  const c = stored(w, id).lc;
  assert.equal(c.final.status, FINAL.DONATION_NOT_COMPLETED);
  assert.equal(c.final.byKind, "both");
  assert.equal(w.db.donors[0].commitmentCardId, null);
  assert.equal(w.db.donors[0].nextAvailableDate, null);
  assert.equal(w.db.units[0].state, "open");
  assert.deepEqual(stored(w, otherId).lc.holdReasons, []);
  assert.deepEqual(stored(w, candId).lc.holdReasons, []);
  assert.equal(w.db.cases.length, 0);
});

test("T-30 the donor disagrees: Needs Attention at once and an Admin case opens", async () => {
  const { w, id } = await startedWorld();
  await must(act(w, w.seeker, id, "donation_didnt_happen"));
  await must(act(w, w.donorUser, id, "i_have_donated", { details: "I donated at the hospital" }));
  assert.equal(stored(w, id).lc.stage, STAGE.NEEDS_ATTENTION);
  assert.equal(w.db.cases.length, 1);
  assert.equal(w.db.cases[0].reason, "failure_disputed");
  assert.equal(w.db.donors[0].commitmentCardId, id); // the Lock stays until the outcome
});

test("a donor's Can't Proceed after Donation Started is a failure report; the seeker's Mark as Complete then disagrees (no completion)", async () => {
  const { w, id } = await startedWorld();
  await must(act(w, w.donorUser, id, "cant_proceed"));
  assert.equal(stored(w, id).lc.failure.reportedBy, "donor");
  assert.deepEqual(names(await view(w, w.seeker, id)), ["donation_didnt_happen", "mark_complete"]);
  await must(act(w, w.seeker, id, "mark_complete"));
  const c = stored(w, id).lc;
  assert.equal(c.stage, STAGE.NEEDS_ATTENTION);
  assert.equal(c.final.status, null);
  assert.equal(w.db.donationLogs.length, 0);
});

test("T-30 no reply in 24h: Needs Attention; REM-FAIL at 12h reaches only the party who must reply", async () => {
  const { w, id } = await startedWorld();
  await must(act(w, w.seeker, id, "donation_didnt_happen"));
  w.advance(12);
  assert.equal(await w.svc.sendDueReminders(id), 1);
  assert.ok(w.db.notes.some((n) => n.userId === w.donorUser && n.eventKey.includes(":rem_fail:")));
  assert.ok(!w.db.notes.some((n) => n.userId === w.seeker && n.eventKey.includes(":rem_fail:")));
  w.advance(11);
  assert.equal((await w.svc.runDueTrigger(id)).trigger, null);
  w.advance(1);
  assert.equal((await w.svc.runDueTrigger(id)).trigger, "fail_lapse");
  assert.equal(stored(w, id).lc.stage, STAGE.NEEDS_ATTENTION);
  assert.equal(w.db.cases[0].reason, "failure_unanswered");
});

// ------------------------------------------------------------------ statements
test("Needs Attention statements: one per party, kept as given, the other party sees only that one was sent", async () => {
  const { w, id } = await needsAttention();
  await must(act(w, w.seeker, id, "donation_didnt_happen", { details: "No donation took place" }));
  const again = await act(w, w.seeker, id, "mark_complete");
  assert.equal(again.ok, false);
  assert.equal(again.reason, "STATEMENT_GIVEN");
  const sv = await view(w, w.seeker, id);
  assert.equal(sv.case.myStatement.kind, "not_happened");
  assert.equal(sv.case.myStatement.details, "No donation took place");
  assert.ok(sv.allowedActions.every((a) => !a.enabled && a.reason === "STATEMENT_GIVEN"));
  const dv = await view(w, w.donorUser, id);
  assert.equal(dv.case.myStatement, null);
  assert.equal(dv.case.otherStatementGiven, true);
  assert.equal(JSON.stringify(dv).includes("No donation took place"), false);
});

// ------------------------------------------------------------------ outcome
test("T-32 the outcome needs the assigned Admin and an allowed basis; one party's word is not enough", async () => {
  const { w, id, caseId } = await needsAttention();
  assert.equal((await w.svc.decide(A, caseId, { outcome: FINAL.CLOSED_UNVERIFIED, basis: "unverified" })).code, "NOT_ASSIGNED");
  await must(w.svc.assign(A, caseId));
  assert.equal((await w.svc.assign(B, caseId)).code, "ASSIGNED_TO_OTHER");
  await must(act(w, w.seeker, id, "mark_complete"));
  // Only the seeker says it happened
  assert.equal((await w.svc.decide(A, caseId, { outcome: FINAL.COMPLETED_ADMIN_VERIFIED, basis: "both_confirmed" })).code, "PARTIES_DO_NOT_CONFIRM");
  assert.equal((await w.svc.decide(A, caseId, { outcome: FINAL.COMPLETED_ADMIN_VERIFIED, basis: "reliable_evidence" })).code, "EVIDENCE_REQUIRED");
  assert.equal((await w.svc.decide(A, caseId, { outcome: FINAL.DONATION_NOT_COMPLETED, basis: "strong_evidence" })).code, "STRONG_EVIDENCE_REQUIRED");
  assert.equal((await w.svc.decide(A, caseId, { outcome: FINAL.CLOSED_UNVERIFIED, basis: "both_confirmed" })).code, "BASIS_NOT_ALLOWED");
  assert.equal(stored(w, id).lc.stage, STAGE.NEEDS_ATTENTION);
});

test("K.1 the donor in Needs Attention is asked to release the requests held behind it", async () => {
  const { w, id, otherId } = await needsAttention();
  assert.equal((await view(w, w.donorUser, id)).heldRequests, 1);
  assert.equal((await view(w, w.seeker, id)).heldRequests, undefined);
  await must(w.svc.releaseAll({ userId: w.donorUser }));
  assert.equal(stored(w, otherId).lc.final.status, FINAL.RELEASED);
  assert.equal((await view(w, w.donorUser, id)).heldRequests, 0);
});

test("T-32 Completed (Admin-verified): 90 days from the verified date, held cards end, the Unit fills", async () => {
  const { w, id, otherId, candId, caseId } = await needsAttention();
  await must(act(w, w.seeker, id, "mark_complete"));
  await must(act(w, w.donorUser, id, "i_have_donated"));
  await must(w.svc.assign(A, caseId));
  const verified = new Date(w.clock.now - 48 * H);
  await must(w.svc.decide(A, caseId, { outcome: FINAL.COMPLETED_ADMIN_VERIFIED, basis: "both_confirmed", verifiedDonationDate: verified.toISOString() }));
  const c = stored(w, id).lc;
  assert.equal(c.final.status, FINAL.COMPLETED_ADMIN_VERIFIED);
  assert.equal(c.final.byKind, "admin");
  assert.equal(new Date(c.eligibleAgainAt).getTime(), verified.getTime() + 90 * DAY * H);
  assert.equal(new Date(w.db.donors[0].nextAvailableDate).getTime(), verified.getTime() + 90 * DAY * H);
  assert.equal(w.db.donationLogs.length, 1);
  assert.equal(w.db.donors[0].commitmentCardId, null);
  assert.equal(w.db.units[0].state, "filled");
  assert.equal(stored(w, otherId).lc.final.status, FINAL.DONOR_DONATED_ELSEWHERE);
  assert.equal(stored(w, candId).lc.final.status, FINAL.UNIT_FILLED);
  assert.equal(w.db.cases[0].status, "closed");
  assert.ok(w.db.pushes.some((p) => p.data.event === "admin_outcome_completed" && p.userId === w.donorUser));
});

test("T-32 Donation Not Completed on strong evidence: a party's file, tiered Strong by the Admin; access is logged", async () => {
  const { w, id, caseId } = await needsAttention();
  await must(act(w, w.seeker, id, "donation_didnt_happen"));
  const up = await must(w.svc.addPartyEvidence({ userId: w.seeker, cardId: id, file: pdf(), note: "Blood bank slip" }));
  // The donor never sees the seeker's file
  assert.equal(JSON.stringify(await view(w, w.donorUser, id)).includes(up.evidenceId), false);
  // Unassigned Admins cannot open or tier it
  assert.equal((await w.svc.openEvidence(B, caseId, up.evidenceId)).code, "EVIDENCE_ACCESS_DENIED");
  await must(w.svc.assign(A, caseId));
  await must(w.svc.setEvidenceTier(A, caseId, up.evidenceId, { tier: "strong" }));
  const open = await must(w.svc.openEvidence(A, caseId, up.evidenceId, "10.0.0.1"));
  assert.match(open.url, /ttl=300/);
  await must(w.svc.openEvidence(S, caseId, up.evidenceId));
  assert.deepEqual(w.db.access.map((a) => [a.adminId, a.capacity, a.action]), [["adminA", "assigned", "tier"], ["adminA", "assigned", "view"], ["adminS", "supervisor", "view"]]);
  await must(w.svc.decide(A, caseId, { outcome: FINAL.DONATION_NOT_COMPLETED, basis: "strong_evidence" }));
  assert.equal(stored(w, id).lc.final.status, FINAL.DONATION_NOT_COMPLETED);
  assert.equal(w.db.units[0].state, "open");
  assert.equal(w.db.donors[0].nextAvailableDate, null); // the donor stays eligible
  // Evidence closes with the case (until an appeal)
  assert.equal((await w.svc.addPartyEvidence({ userId: w.donorUser, cardId: id, file: pdf() })).code, "EVIDENCE_CLOSED");
});

test("Closed - Unverified: presumed rest from Donation Started; only a silent party can be restricted, and only by the Admin", async () => {
  const { w, id, caseId, seekerB } = await needsAttention();
  const startedAt = new Date(stored(w, id).lc.donationStartedAt).getTime();
  await must(act(w, w.seeker, id, "donation_didnt_happen"));
  await must(w.svc.assign(A, caseId));
  await must(w.svc.logContact(A, caseId, { party: "donor", method: "call", result: "no_response" }));
  await must(w.svc.logContact(A, caseId, { party: "seeker", method: "call", result: "reached" }));
  assert.equal((await w.svc.decide(A, caseId, { outcome: FINAL.CLOSED_UNVERIFIED, basis: "unverified", restrict: ["seeker"] })).code, "PARTY_NOT_SILENT");
  await must(w.svc.decide(A, caseId, { outcome: FINAL.CLOSED_UNVERIFIED, basis: "unverified", restrict: ["donor"] }));
  const d = w.db.donors[0];
  assert.equal(new Date(d.nextAvailableDate).getTime(), startedAt + 90 * DAY * H);
  assert.equal(w.db.donationLogs.length, 0); // not a donation
  assert.equal(w.db.units[0].state, "open");
  assert.equal(new Date(d.requestRestrictedUntil).getTime(), w.clock.now + 7 * DAY * H);
  assert.equal(w.db.restrictions.length, 1);
  assert.ok(w.db.notes.some((n) => n.userId === w.donorUser && n.eventKey.includes(":restriction_applied:")));
  // A restricted donor gets no new requests
  Object.assign(d, { nextAvailableDate: null, isAvailable: true }); // rest aside, the restriction alone refuses
  const r = await requestability.check(w.repo, { seekerUserId: seekerB, donorId: "donor1", now: new Date(w.clock.now) });
  assert.equal(r.code, "DONOR_RESTRICTED");
  // The donor's view shows the outcome, the restriction and the appeal window
  const dv = await view(w, w.donorUser, id);
  assert.equal(dv.case.outcome.status, FINAL.CLOSED_UNVERIFIED);
  assert.equal(dv.case.restriction.active, true);
  assert.equal(dv.case.appeal.canAppeal, true);
  // An Admin lifts the presumed rest early (Q-ADM-1)
  d.nextAvailableDate = new Date(startedAt + 90 * DAY * H);
  await must(w.svc.liftPresumedRest(A, caseId));
  assert.equal(new Date(w.db.donors[0].nextAvailableDate).getTime(), w.clock.now);
});

test("Silent (Q-ADM-4): whoever gave their account in the app is not Silent, also when no Admin contact was answered", () => {
  const { silentParties } = require("../services/requestLifecycle/cases");
  const noAnswer = (...parties) => ({ contacts: parties.map((party) => ({ party, method: "call", result: "no_response" })) });
  const failure = (reportedBy, response = null) => ({ reportedBy, reportedAt: new Date(0), response });
  const both = noAnswer("seeker", "donor");
  assert.deepEqual(silentParties(both, {}), ["seeker", "donor"]);
  assert.deepEqual(silentParties(both, { failure: failure("seeker") }), ["donor"], "a failure report is an account");
  assert.deepEqual(silentParties(both, { failure: failure("donor") }), ["seeker"]);
  assert.deepEqual(silentParties(both, { failure: failure("seeker", { role: "donor", kind: "happened" }) }), [], "so is the answer to one");
  assert.deepEqual(silentParties(both, { statements: [{ role: "seeker", kind: "happened" }] }), ["donor"]);
  assert.deepEqual(silentParties({ contacts: [] }, {}), [], "nobody was contacted yet");
  assert.deepEqual(silentParties({ contacts: [...both.contacts, { party: "donor", result: "reached" }] }, {}), ["seeker"]);
});

test("a seeker who reported the failed donation cannot be restricted as Silent; the donor who never answered can", async () => {
  const w = makeWorld();
  const r = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+" } }));
  const id = r.card.id;
  for (const [u, a] of [[w.donorUser, "accept"], [w.donorUser, "choose"], [w.seeker, "confirm_arrangement"], [w.donorUser, "donation_started"], [w.seeker, "donation_didnt_happen"]]) await must(act(w, u, id, a));
  w.advance(24); // no answer from the donor: Needs Attention
  await must(w.svc.getCard({ userId: w.seeker, cardId: id }));
  const caseId = w.db.cases[0]._id;
  await must(w.svc.assign(A, caseId));
  for (const party of ["seeker", "donor"]) await must(w.svc.logContact(A, caseId, { party, method: "call", result: "no_response" }));
  assert.deepEqual((await must(w.svc.caseDetail(A, caseId))).silent, ["donor"]);
  assert.equal((await w.svc.decide(A, caseId, { outcome: FINAL.CLOSED_UNVERIFIED, basis: "unverified", restrict: ["seeker"] })).code, "PARTY_NOT_SILENT");
  await must(w.svc.decide(A, caseId, { outcome: FINAL.CLOSED_UNVERIFIED, basis: "unverified", restrict: ["donor"] }));
  assert.deepEqual(w.db.restrictions.map((x) => x.role), ["donor"]);
});

test("a restricted seeker may hold one active Simple request", async () => {
  const { w, id, caseId } = await needsAttention();
  await must(act(w, w.donorUser, id, "i_have_donated"));
  await must(w.svc.assign(A, caseId));
  await must(w.svc.logContact(A, caseId, { party: "seeker", method: "sms", result: "no_response" }));
  await must(w.svc.decide(A, caseId, { outcome: FINAL.CLOSED_UNVERIFIED, basis: "unverified", restrict: ["seeker"] }));
  const d3 = w.addDonor(3);
  const d4 = w.addDonor(4);
  // The seeker's other open requests: the candidate card on the same request ended? keep one open
  const open = new Set(w.db.cards.filter((c) => c.seekerId === w.seeker && !c.lc.final.status).map((c) => c.lc.parentRequestId));
  if (open.size === 0) await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: d3._id, bloodGroup: "O+" } }));
  const r = await w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: d4._id, bloodGroup: "O+" } });
  assert.equal(r.code, "SEEKER_RESTRICTED");
  // A supervisor lifts it; the seeker can request again
  await must(w.svc.liftRestriction(S, w.db.restrictions[0]._id, { reason: "Reached by phone" }));
  await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: d4._id, bloodGroup: "O+" } }));
});

// ------------------------------------------------------------------ appeals
test("appeal: once per party within 7 days, decided by a different Admin; a changed outcome reverts its effects", async () => {
  const { w, id, caseId } = await needsAttention();
  await must(w.svc.assign(A, caseId));
  await must(w.svc.logContact(A, caseId, { party: "donor", method: "call", result: "no_response" }));
  await must(w.svc.decide(A, caseId, { outcome: FINAL.CLOSED_UNVERIFIED, basis: "unverified", restrict: ["donor"] }));
  assert.equal((await w.svc.appealOutcome({ userId: w.donorUser, cardId: id, body: {} })).code, "REASON_REQUIRED");
  await must(w.svc.appealOutcome({ userId: w.donorUser, cardId: id, body: { reason: "I was in hospital" } }));
  assert.equal((await w.svc.appealOutcome({ userId: w.donorUser, cardId: id, body: { reason: "again" } })).code, "APPEAL_GIVEN");
  assert.equal(w.db.cases[0].retainUntil, null); // retention paused while the appeal is open
  // The appeal Admin can add evidence context; the donor can add a file with the appeal
  const ev = await must(w.svc.addPartyEvidence({ userId: w.donorUser, cardId: id, file: pdf() }));
  const appealId = w.db.cases[0].appeals[0]._id;
  assert.equal((await w.svc.decideAppeal(A, caseId, appealId, { decision: "uphold" })).code, "DIFFERENT_ADMIN_REQUIRED");
  await must(w.svc.openEvidence(B, caseId, ev.evidenceId)); // the appeal Admin may open files
  await must(w.svc.setEvidenceTier(B, caseId, ev.evidenceId, { tier: "strong" }));
  await must(w.svc.decideAppeal(B, caseId, appealId, { decision: "change", outcome: FINAL.DONATION_NOT_COMPLETED, basis: "strong_evidence" }));
  const c = stored(w, id).lc;
  assert.equal(c.final.status, FINAL.DONATION_NOT_COMPLETED);
  assert.equal(c.final.appealedFrom, FINAL.CLOSED_UNVERIFIED);
  // The presumed rest and the restriction are lifted
  assert.equal(w.db.donors[0].presumedRestCardId, null);
  assert.equal(w.db.donors[0].requestRestrictedUntil, null);
  assert.ok(w.db.restrictions[0].liftedAt);
  assert.ok(w.db.cases[0].retainUntil);
  // The seeker's window closes after 7 days
  w.advance(7 * DAY);
  assert.equal((await w.svc.appealOutcome({ userId: w.seeker, cardId: id, body: { reason: "late" } })).code, "APPEAL_WINDOW_ENDED");
});

test("restriction appeal is decided by an Admin other than the one who applied it", async () => {
  const { w, caseId } = await needsAttention();
  await must(w.svc.assign(A, caseId));
  await must(w.svc.logContact(A, caseId, { party: "donor", method: "call", result: "no_response" }));
  await must(w.svc.decide(A, caseId, { outcome: FINAL.CLOSED_UNVERIFIED, basis: "unverified", restrict: ["donor"] }));
  const rid = w.db.restrictions[0]._id;
  assert.equal((await w.svc.appealRestriction({ userId: w.seeker, restrictionId: rid, body: { reason: "x" } })).code, "NOT_FOUND");
  await must(w.svc.appealRestriction({ userId: w.donorUser, restrictionId: rid, body: { reason: "My phone was broken" } }));
  assert.equal((await w.svc.decideRestrictionAppeal(A, rid, { decision: "lift" })).code, "DIFFERENT_ADMIN_REQUIRED");
  await must(w.svc.decideRestrictionAppeal(B, rid, { decision: "lift" }));
  assert.ok(w.db.restrictions[0].liftedAt);
  assert.equal(w.db.restrictions[0].appeal.status, "lifted");
  assert.equal(w.db.donors[0].requestRestrictedUntil, null);
  const mine = await must(w.svc.myRestrictions({ userId: w.donorUser }));
  assert.deepEqual(mine.restrictions, []);
});

// ------------------------------------------------------------------ retention
test("evidence is deleted 12 months after closure; a legal hold pauses it", async () => {
  const { w, id, caseId } = await needsAttention();
  await must(act(w, w.seeker, id, "donation_didnt_happen"));
  await must(w.svc.addPartyEvidence({ userId: w.seeker, cardId: id, file: pdf() }));
  await must(w.svc.assign(A, caseId));
  await must(w.svc.decide(A, caseId, { outcome: FINAL.CLOSED_UNVERIFIED, basis: "unverified" }));
  assert.equal((await w.svc.setLegalHold(A, caseId, { on: true })).code, "SUPERVISOR_ONLY");
  await must(w.svc.setLegalHold(S, caseId, { on: true }));
  w.advance(400 * DAY);
  assert.equal(await w.svc.purgeExpiredEvidence(), 0);
  assert.equal(w.db.files.length, 1);
  await must(w.svc.setLegalHold(S, caseId, { on: false }));
  assert.equal(await w.svc.purgeExpiredEvidence(), 0); // a fresh 12 months from the release
  w.advance(366 * DAY);
  assert.equal(await w.svc.purgeExpiredEvidence(), 1);
  assert.equal(w.db.files.length, 0);
  assert.ok(w.db.evidence[0].deletedAt);
  assert.equal((await w.svc.openEvidence(A, caseId, w.db.evidence[0]._id)).code, "EVIDENCE_DELETED");
});

test("a card built with failure, statements and an appealed final validates against the model", () => {
  const mongoose = require("mongoose");
  const { DonationRequest } = require("../models/formModel");
  const oid = () => new mongoose.Types.ObjectId();
  const doc = new DonationRequest({
    seekerId: oid(),
    donorId: oid(),
    requestedBloodType: "O+",
    seekerName: "Ali",
    seekerPhone: "0300",
    seekerLocation: { province: "Punjab", city: "Lahore", addressLine: "12 Mall Road" },
    engine: "v2",
    lc: {
      method: "simple",
      parentRequestId: oid(),
      unitId: oid(),
      stage: null,
      failure: { reportedBy: "seeker", reportedAt: new Date(), kind: "not_happened", response: { role: "donor", kind: "happened", at: new Date() } },
      statements: [{ role: "seeker", kind: "not_happened", via: "donation_didnt_happen", details: "x", at: new Date() }],
      needsAttentionReason: "failure_disputed",
      final: { status: FINAL.DONATION_NOT_COMPLETED, at: new Date(), byKind: "admin", cause: "appeal", appealedFrom: FINAL.CLOSED_UNVERIFIED },
    },
  });
  assert.equal(doc.validateSync(), undefined);
  assert.equal(doc.lc.statements[0].kind, "not_happened");
  assert.equal(doc.lc.final.appealedFrom, FINAL.CLOSED_UNVERIFIED);
  assert.equal(doc.lc.failure.response.role, "donor");
});

test("the outcome is stored on the case even when a contact is logged in the same moment", async () => {
  const { w, caseId } = await needsAttention();
  const admin = { id: "admin-1", supervisor: false };
  await must(w.svc.assign(admin, caseId));
  const original = w.repo.updateCase;
  let raced = false;
  w.repo.updateCase = async (cid, version, set) => {
    if (set.status === "closed" && !raced) {
      raced = true;
      await w.repo.pushContact(cid, version, { adminId: "admin-1", at: new Date(w.clock.now), party: "donor", method: "call", result: "reached" });
    }
    return original(cid, version, set);
  };
  const r = await must(w.svc.decide(admin, caseId, { outcome: FINAL.CLOSED_UNVERIFIED, basis: "unverified" }));
  assert.equal(r.case.status, "closed");
  assert.equal(w.db.cases[0].status, "closed");
  assert.equal(w.db.cases[0].contacts.length, 1);
});
