// Appointment Request (FD 10, 6.1; T-01, T-05, T-06, T-14, T-33, T-34; UI/UX I):
// creation and the 6h block, T4 and its decision window, the Choose window, T2
// capped at the cutoff, T3 at the date end, the cutoff by stage (CF-1 / DR-14),
// multi-unit Find Another Donor, single-unit candidates and changing the date.
// In-memory repository, fake clock. T0 is 5 Jan 2026 09:00 PKT.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { FINAL, STAGE } = require("../services/requestLifecycle/statuses");
const { makeWorld, T0, H } = require("./helpers/lifecycleWorld");
const timers = require("../services/requestLifecycle/timers");

const act = (w, userId, cardId, action, body) => w.svc.act({ userId, cardId, action, body });
const stored = (w, id) => w.db.cards.find((c) => c._id === String(id));
const names = (card) => card.allowedActions.map((a) => a.action);
const find = (card, a) => card.allowedActions.find((x) => x.action === a);
const view = async (w, userId, id) => (await w.svc.getCard({ userId, cardId: id })).card;
const iso = (ms) => new Date(ms).toISOString();
async function must(p) {
  const r = await p;
  assert.equal(r.ok, true, `${r.code} ${JSON.stringify(r.skipped || r.reason || "")}`);
  return r;
}

// 9 Jan 2026: cutoff 8 Jan 19:00Z = T0 + 87h; Choose opens T0 + 39h; date ends T0 + 111h
const DATE = "2026-01-09";
const CUTOFF = T0 + 87 * H;
const OPENS = T0 + 39 * H;
const DATE_END = T0 + 111 * H;

async function appointment({ units = 1, donors = 1, date = DATE } = {}) {
  const w = makeWorld();
  const ds = [w.db.donors[0]];
  for (let i = 2; i <= donors; i += 1) ds.push(w.addDonor(i));
  const r = await must(w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "appointment", bloodGroup: "O+", date, units, donorIds: ds.map((d) => d._id) } }));
  return { w, r, id: r.request.id, ds, card: r.card };
}

// ------------------------------------------------------------------ pure rules
test("appointment times (Q-APT-4): cutoff 00:00 PKT, Choose opens 48h before, the date ends 24h after; 6h block", () => {
  const a = timers.appointmentTimes(DATE);
  assert.equal(a.cutoff.toISOString(), iso(CUTOFF));
  assert.equal(a.chooseOpensAt.toISOString(), iso(OPENS));
  assert.equal(a.dateEnd.toISOString(), iso(DATE_END));
  assert.equal(timers.appointmentTimes("9 Jan"), null);
  assert.equal(timers.apptOpenFor(new Date(CUTOFF - 7 * H), a.cutoff), true);
  assert.equal(timers.apptOpenFor(new Date(CUTOFF - 6 * H), a.cutoff), false);
  assert.equal(timers.t4End(new Date(CUTOFF - 10 * H), a.cutoff).toISOString(), iso(CUTOFF));
  assert.equal(timers.apptT2End(new Date(T0), a.cutoff).toISOString(), iso(T0 + 12 * H));
});

// ------------------------------------------------------------------ create (T-01, D-17)
test("create: T4 = 24h, the date on the card; refused within 6h of the cutoff with a Simple suggestion", async () => {
  const { w, card } = await appointment();
  assert.equal(card.method, "appointment");
  assert.equal(card.deadline.kind, "t4");
  assert.equal(card.deadline.at, iso(T0 + 24 * H));
  assert.equal(card.appointment.date, DATE);
  assert.equal(card.appointment.cutoff, iso(CUTOFF));
  // 5 Jan starts at 00:00 PKT, already past; 6 Jan's cutoff is 15h away (allowed)
  const tooSoon = await w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "appointment", bloodGroup: "O+", date: "2026-01-05", donorId: w.addDonor(5)._id } });
  assert.equal(tooSoon.code, "APPOINTMENT_TOO_SOON");
  assert.equal(tooSoon.suggest, "simple");
  w.advance(10); // 6 Jan cutoff now 5h away
  const alsoSoon = await w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "appointment", bloodGroup: "O+", date: "2026-01-06", donorId: w.addDonor(6)._id } });
  assert.equal(alsoSoon.code, "APPOINTMENT_TOO_SOON");
  const bad = await w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "appointment", bloodGroup: "O+", date: "soon", donorId: "donor1" } });
  assert.equal(bad.code, "INVALID_APPOINTMENT_DATE");
});

// ------------------------------------------------------------------ T4 and its decision (T-05, T-06, DR-10)
test("T4 lapse: 12h decision capped at the cutoff; +24h, Remove, Find More Donors; no Unlimited; +24h hidden within 6h", async () => {
  const { w, card } = await appointment();
  w.advance(24);
  assert.equal((await w.svc.runDueTrigger(card.id)).trigger, "t4_lapse");
  let s = await view(w, w.seeker, card.id);
  assert.equal(s.label, "waiting_for_seeker_decision");
  assert.deepEqual(names(s).sort(), ["extend_24h", "find_more_donors", "remove"]);
  assert.equal(s.deadline.at, iso(T0 + 36 * H));
  const d = await view(w, w.donorUser, card.id);
  assert.equal(find(d, "accept").enabled, false);
  // +24h from the tap
  s = (await must(act(w, w.seeker, card.id, "extend_24h", {}))).card;
  assert.equal(s.deadline.kind, "t4");
  assert.equal(s.deadline.at, iso(T0 + 48 * H));
  // Next lapse near the cutoff: the decision window is capped, +24h not offered
  w.advance(24);
  await w.svc.runDueTrigger(card.id); // T0+48h lapse
  await must(act(w, w.seeker, card.id, "extend_24h", {})); // T4 -> T0+72h
  w.advance(24);
  await w.svc.runDueTrigger(card.id); // decision window T0+72h .. min(T0+84h, cutoff)
  w.advance(10); // T0+82h: 5h to the cutoff
  s = await view(w, w.seeker, card.id);
  assert.equal(names(s).includes("extend_24h"), false);
  assert.equal(find(s, "find_more_donors").enabled, false);
  // The cutoff comes first: Appointment Window Closed (not Expired)
  w.advance(6);
  assert.equal((await w.svc.runDueTrigger(card.id)).trigger, "appt_cutoff");
  assert.equal(stored(w, card.id).lc.final.status, FINAL.APPOINTMENT_WINDOW_CLOSED);
});

// ------------------------------------------------------------------ Choose window (D-14, D-17, D-49)
test("Accept any time, no post-Accept window; Choose only from 48h before the date to the cutoff; T2 capped; T3 = date end", async () => {
  const { w, card } = await appointment();
  let d = (await must(act(w, w.donorUser, card.id, "accept", {}))).card;
  assert.equal(d.deadline.kind, "choose_opens");
  assert.equal(d.deadline.at, iso(OPENS));
  assert.equal(find(d, "choose").enabled, false);
  assert.equal(find(d, "choose").reason, "CHOOSE_NOT_OPEN");
  const refused = await act(w, w.donorUser, card.id, "choose", {});
  assert.equal(refused.code, "ACTION_DISABLED");
  w.advance(39);
  assert.equal((await w.svc.runDueTrigger(card.id)).trigger, "choose_opens");
  d = await view(w, w.donorUser, card.id);
  assert.equal(d.deadline.kind, "cutoff");
  assert.equal(find(d, "choose").enabled, true);
  w.advance(40); // T0+79h: 8h to the cutoff
  const s = (await must(act(w, w.donorUser, card.id, "choose", {}))).card;
  assert.equal(s.stage, STAGE.SEEKER_SELECTED);
  assert.equal(s.deadline.at, iso(CUTOFF)); // T2 capped at the cutoff
  const c = (await must(act(w, w.seeker, card.id, "confirm_arrangement", {}))).card;
  assert.equal(c.deadline.kind, "t3");
  assert.equal(c.deadline.at, iso(DATE_END));
  // The cutoff does not affect a confirmed arrangement
  w.advance(9);
  assert.equal((await w.svc.runDueTrigger(card.id)).trigger, null);
  assert.equal(stored(w, card.id).lc.stage, STAGE.ARRANGEMENT_CONFIRMED);
});

test("Seeker Selected at the cutoff: T2 lapses as Confirmation Time Ended", async () => {
  const { w, card } = await appointment();
  await must(act(w, w.donorUser, card.id, "accept", {}));
  w.advance(80);
  await w.svc.runDueTrigger(card.id); // choose_opens
  await must(act(w, w.donorUser, card.id, "choose", {}));
  w.advance(7);
  assert.equal((await w.svc.runDueTrigger(card.id)).trigger, "t2_lapse");
  assert.equal(stored(w, card.id).lc.final.status, FINAL.CONFIRMATION_TIME_ENDED);
});

// ------------------------------------------------------------------ the cutoff by stage (FD 10.2, CF-1 / DR-14)
async function heldByAnotherSeeker() {
  const { w, card } = await appointment();
  await must(act(w, w.donorUser, card.id, "accept", {}));
  // Another seeker's Simple request to the same donor, accepted and chosen: Donor Busy
  const other = w.addSeeker("user-seekerB");
  const r = await must(w.svc.createSimpleRequest({ seekerUserId: other, body: { bloodGroup: "O+", donorId: "donor1", validity: { hours: 168 } } }));
  w.advance(70);
  await w.svc.runDueTrigger(card.id); // choose_opens
  await must(act(w, w.donorUser, r.card.id, "accept", {}));
  await must(act(w, w.donorUser, r.card.id, "choose", {}));
  assert.deepEqual(stored(w, card.id).lc.holdReasons, ["donor_busy"]);
  return { w, card, other, otherCard: r.card };
}

test("held at the cutoff: stays held; still held when the date ends → Appointment Date Passed", async () => {
  const { w, card } = await heldByAnotherSeeker();
  w.advance(17); // past the cutoff (T0+87h)
  assert.equal((await w.svc.runDueTrigger(card.id)).trigger, null);
  assert.equal(stored(w, card.id).lc.final.status, null);
  const s = await view(w, w.seeker, card.id);
  assert.equal(s.label, "committed_elsewhere");
  assert.deepEqual(names(s), ["no_longer_need"]);
  assert.ok(stored(w, card.id).lc.nextDeadlineAt);
  w.advance(24); // past the date end (T0+111h)
  assert.equal((await w.svc.runDueTrigger(card.id)).trigger, "appt_date_passed");
  assert.equal(stored(w, card.id).lc.final.status, FINAL.APPOINTMENT_DATE_PASSED);
});

test("held at the cutoff: the hold clears after the cutoff → Appointment Window Closed (no reactivation)", async () => {
  const { w, card, otherCard } = await heldByAnotherSeeker();
  w.advance(17);
  // The other commitment ended at its own T2: the late tap is refused, and the held
  // card would reactivate, but the cutoff passed
  assert.equal((await act(w, "user-seekerB", otherCard.id, "cancel_arrangement", {})).code, "REQUEST_CHANGED");
  assert.equal(stored(w, otherCard.id).lc.final.status, FINAL.CONFIRMATION_TIME_ENDED);
  assert.equal(stored(w, card.id).lc.final.status, FINAL.APPOINTMENT_WINDOW_CLOSED);
});

test("held before the cutoff and cleared before it: resumes with the Choose window", async () => {
  const { w, card, otherCard } = await heldByAnotherSeeker();
  await must(act(w, "user-seekerB", otherCard.id, "cancel_arrangement", {}));
  const d = await view(w, w.donorUser, card.id);
  assert.deepEqual(d.holdReasons, []);
  assert.equal(d.deadline.kind, "cutoff");
  assert.equal(find(d, "choose").enabled, true);
});

test("Pending or Accepted and not held at the cutoff → Appointment Window Closed for both", async () => {
  const { w, card } = await appointment({ units: 2, donors: 2 });
  const second = w.db.cards.find((c) => c._id !== card.id);
  await must(act(w, w.donorUser, card.id, "accept", {}));
  w.advance(87);
  for (const id of [card.id, second._id]) {
    assert.equal((await w.svc.runDueTrigger(id)).trigger, "appt_cutoff");
    assert.equal(stored(w, id).lc.final.status, FINAL.APPOINTMENT_WINDOW_CLOSED);
  }
});

// ------------------------------------------------------------------ Units (Q-APT-6)
test("multi-unit: one card per Unit; Find Another Donor fills an open Unit; refused within 6h of the cutoff", async () => {
  const { w, id } = await appointment({ units: 3, donors: 1 });
  const a = (await must(w.svc.getAppointment({ userId: w.seeker, requestId: id }))).appointment;
  assert.equal(a.multiUnit, true);
  assert.deepEqual(a.units.map((u) => u.state), ["in_progress", "open", "open"]);
  assert.equal(a.allowed.findAnother, true);
  const d2 = w.addDonor(2);
  const r = await must(w.svc.findAppointmentDonor({ seekerUserId: w.seeker, requestId: id, unitId: a.units[1].id, body: { donorId: d2._id } }));
  assert.equal(r.card.appointment.unitNumber, 2);
  assert.equal(r.card.appointment.unitsTotal, 3);
  // A second card on the same Unit is refused
  const again = await w.svc.findAppointmentDonor({ seekerUserId: w.seeker, requestId: id, unitId: a.units[1].id, body: { donorId: w.addDonor(3)._id } });
  assert.equal(again.code, "UNIT_HAS_CARD");
  // Single-unit-only actions are not on a multi-unit card
  w.advance(24);
  await w.svc.runDueTrigger(r.card.id);
  assert.equal(names(await view(w, w.seeker, r.card.id)).includes("find_more_donors"), false);
  w.advance(58); // 5h to the cutoff
  const late = await w.svc.findAppointmentDonor({ seekerUserId: w.seeker, requestId: id, unitId: a.units[2].id, body: { donorId: w.addDonor(4)._id } });
  assert.equal(late.code, "APPOINTMENT_TOO_SOON");
  const after = (await w.svc.getAppointment({ userId: w.seeker, requestId: id })).appointment;
  assert.equal(after.allowed.findAnother, false);
  assert.equal(after.allowed.findAnotherReason, "APPOINTMENT_TOO_SOON");
});

test("single-unit: Add Another Donor for This Unit; a candidate added while one is arranged starts On Hold", async () => {
  const { w, id, card } = await appointment();
  const d2 = w.addDonor(2);
  const r = await must(w.svc.addDonor({ seekerUserId: w.seeker, requestId: id, body: { donorId: d2._id } }));
  assert.equal(r.card.method, "appointment");
  assert.deepEqual(r.card.holdReasons, []);
  await must(act(w, w.donorUser, card.id, "accept", {}));
  w.advance(40);
  await w.svc.runDueTrigger(card.id);
  await must(act(w, w.donorUser, card.id, "choose", {}));
  assert.deepEqual(stored(w, r.card.id).lc.holdReasons, ["unit_being_arranged"]);
  const r3 = await must(w.svc.addDonor({ seekerUserId: w.seeker, requestId: id, body: { donorId: w.addDonor(3)._id } }));
  assert.deepEqual(r3.card.holdReasons, ["unit_being_arranged"]);
  w.advance(42); // 5h to the cutoff
  const late = await w.svc.addDonor({ seekerUserId: w.seeker, requestId: id, body: { donorId: w.addDonor(4)._id } });
  assert.equal(late.code, "APPOINTMENT_TOO_SOON");
});

// ------------------------------------------------------------------ date editing (Q-APT-8)
test("the date changes only before any Accept; open cards take the new times", async () => {
  const { w, id, card } = await appointment({ units: 2, donors: 2 });
  const a = (await w.svc.getAppointment({ userId: w.seeker, requestId: id })).appointment;
  assert.equal(a.allowed.changeDate, true);
  // Earlier date: T4 is capped at the new cutoff (7 Jan 00:00 PKT = T0 + 39h)
  const r = await must(w.svc.changeAppointmentDate({ userId: w.seeker, requestId: id, body: { date: "2026-01-06", version: a.version } }));
  assert.equal(r.appointment.date, "2026-01-06");
  const lc = stored(w, card.id).lc;
  assert.equal(new Date(lc.appt.cutoff).toISOString(), iso(T0 + 15 * H));
  assert.equal(new Date(lc.deadline.at).toISOString(), iso(T0 + 15 * H));
  const back = await must(w.svc.changeAppointmentDate({ userId: w.seeker, requestId: id, body: { date: DATE } }));
  assert.equal(new Date(stored(w, card.id).lc.deadline.at).toISOString(), iso(T0 + 24 * H));
  await must(act(w, w.donorUser, card.id, "accept", {}));
  const refused = await w.svc.changeAppointmentDate({ userId: w.seeker, requestId: id, body: { date: "2026-01-10" } });
  assert.equal(refused.code, "APPOINTMENT_ACCEPTED");
  const after = (await w.svc.getAppointment({ userId: w.seeker, requestId: id })).appointment;
  assert.equal(after.allowed.changeDate, false);
  assert.ok(back.appointment);
});

test("a held Pending T4 resumes with at least 12h, never past the cutoff", async () => {
  const { w, card } = await appointment();
  const other = w.addSeeker("user-seekerB");
  const r = await must(w.svc.createSimpleRequest({ seekerUserId: other, body: { bloodGroup: "O+", donorId: "donor1" } }));
  w.advance(20);
  await must(act(w, w.donorUser, r.card.id, "accept", {}));
  await must(act(w, w.donorUser, r.card.id, "choose", {}));
  assert.deepEqual(stored(w, card.id).lc.holdReasons, ["donor_busy"]);
  w.advance(2);
  await must(act(w, w.donorUser, r.card.id, "cancel_selection", {}));
  const lc = stored(w, card.id).lc;
  assert.equal(lc.deadline.kind, "t4");
  assert.equal(new Date(lc.deadline.at).toISOString(), iso(T0 + 22 * H + 12 * H)); // 4h remained -> 12h
});

test("date change: each affected donor is told the new date once; the same date changes nothing", async () => {
  const { w, id } = await appointment({ units: 2, donors: 2 });
  const notes = () => w.db.notes.filter((n) => n.eventKey.split(":")[2] === "appointment_date_changed");
  const pushes = () => w.db.pushes.filter((p) => p.data && p.data.event === "appointment_date_changed");
  const same = await must(w.svc.changeAppointmentDate({ userId: w.seeker, requestId: id, body: { date: DATE } }));
  assert.equal(same.unchanged, true);
  assert.equal(notes().length, 0);
  await must(w.svc.changeAppointmentDate({ userId: w.seeker, requestId: id, body: { date: "2026-01-10" } }));
  const donorNotes = notes().filter((n) => n.data.role === "donor");
  assert.equal(donorNotes.length, 2); // one per affected donor
  assert.match(donorNotes[0].message, /Sat 10 Jan 2026/);
  assert.equal(pushes().length, 2);
  assert.match(pushes()[0].message, /Sat 10 Jan 2026/);
  assert.equal(notes().filter((n) => n.data.role === "donor").length, 2);
});

test("units: one or more, no upper cap (Q-APT-6; the specification sets no maximum)", async () => {
  const { w, id } = await appointment({ units: 25 });
  assert.equal(w.db.units.filter((u) => u.requestId === id).length, 25);
  const zero = await w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { method: "appointment", bloodGroup: "O+", date: DATE, units: 0, donorId: w.addDonor(9)._id } });
  assert.equal(zero.code, "INVALID_UNITS");
});
