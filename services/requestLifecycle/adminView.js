// Admin monitoring of the new Request Lifecycle (Step 9): pure mappings for the
// dashboard's Requests page (method, exact status names, stage, deadline in PKT,
// Needs Attention) and the request detail timeline. Read-only; contact details
// are not part of these rows (privacy, VG-1).
const { fixture, STAGE } = require("./statuses");
const { isEarlier, statusKeyOf, statusNameOf, endedAt } = require("./earlierRequests");
const { formatPktClock, pktDateKey } = require("../../utils/pkt");

const NAMES = Object.fromEntries([...fixture.stages, ...fixture.finals, ...fixture.holdReasons, ...fixture.labels].map((x) => [x.key, x.name]));
const nameOf = (key) => (key ? NAMES[key] || key : null);
const iso = (d) => (d ? new Date(d).toISOString() : null);
const pkt = (d) => (d ? { at: iso(d), pktTime: formatPktClock(new Date(d)), pktDate: pktDateKey(new Date(d)) } : null);

// The list filter values the dashboard offers. "earlier" = requests made before this lifecycle.
const ADMIN_FILTERS = ["all", "open", "needs_attention", "on_hold", "ended", "earlier", ...fixture.stages.map((s) => s.key), ...fixture.finals.map((f) => f.key)];

/** Mongo filter for one dashboard filter value. */
function adminFilter(value, { method } = {}) {
  if (value === "earlier") return { engine: { $ne: "v2" } };
  const f = { engine: "v2" };
  if (method) f["lc.method"] = method;
  const stages = fixture.stages.map((s) => s.key);
  const finals = fixture.finals.map((x) => x.key);
  if (value === "open") f["lc.final.status"] = null;
  else if (value === "ended") f["lc.final.status"] = { $ne: null };
  else if (value === "needs_attention") Object.assign(f, { "lc.final.status": null, "lc.stage": STAGE.NEEDS_ATTENTION });
  else if (value === "on_hold") Object.assign(f, { "lc.final.status": null, "lc.holdReasons.0": { $exists: true } });
  else if (stages.includes(value)) Object.assign(f, { "lc.final.status": null, "lc.stage": value });
  else if (finals.includes(value)) f["lc.final.status"] = value;
  return f;
}

/** One row of the admin Requests page. */
function adminRow(card, donor = null) {
  if (isEarlier(card) && card.status) return earlierRow(card, donor);
  const lc = card.lc || {};
  const final = lc.final && lc.final.status ? lc.final.status : null;
  const held = !final && (lc.holdReasons || []).length > 0;
  const d = lc.deadline || {};
  return {
    id: String(card._id),
    engine: "v2",
    method: lc.method || null,
    bloodGroup: card.requestedBloodType || "",
    status: final || lc.stage || null,
    statusName: nameOf(final || lc.stage),
    stage: lc.stage || null,
    stageName: nameOf(lc.stage),
    final: final ? { status: final, name: nameOf(final), at: iso(lc.final.at), by: lc.final.byKind || null } : null,
    held,
    holdReasons: (lc.holdReasons || []).map((h) => ({ key: h, name: nameOf(h) })),
    label: lc.label ? { key: lc.label, name: nameOf(lc.label) } : null,
    needsAttention: !final && lc.stage === STAGE.NEEDS_ATTENTION,
    needsAttentionAt: iso(lc.needsAttentionAt),
    deadline: !final && d.at && d.pausedRemainingMs == null ? { kind: d.kind, ...pkt(d.at) } : null,
    paused: !final && d.pausedRemainingMs != null ? { remainingMs: d.pausedRemainingMs } : null,
    seeker: { id: String(card.seekerId), name: card.seekerName || "" },
    donor: { id: String(card.donorId), name: donor ? donor.fullName || "" : "" },
    city: (card.seekerLocation && card.seekerLocation.city) || "",
    requestId: lc.parentRequestId ? String(lc.parentRequestId) : null,
    unitId: lc.unitId ? String(lc.unitId) : null,
    version: lc.version || 0,
    createdAt: iso(card.createdAt),
    updatedAt: iso(card.updatedAt),
  };
}

/** A request made before this lifecycle: its status as shown in the app, and the stored one. */
function earlierRow(r, donor) {
  const status = statusKeyOf(r);
  const name = statusNameOf(r);
  return {
    ...adminRow({ ...r, status: null }, donor),
    engine: "earlier",
    status,
    statusName: name,
    earlierStatus: r.status,
    final: { status, name, at: iso(endedAt(r)), by: null },
    createdAt: iso(r.requestedAt || r.createdAt),
  };
}

// Steps recorded on requests made before this lifecycle.
const EARLIER_STEPS = [
  ["lockedAt", "Seeker locked the donor"],
  ["donationStartedAt", "Donor started the donation"],
  ["seekerAgreedAt", "Seeker agreed to the donation"],
  ["donorMarkedDonatedAt", "Donor marked the donation as given"],
  ["donorUnableAt", "Donor could not donate"],
  ["reportedAt", "Seeker reported a delay"],
  ["releasedAt", "Donor released"],
  ["cancelledAt", "Request cancelled"],
  ["expiredAt", "Request expired"],
  ["completedAt", "Donation completed"],
];
const earlierTimeline = (r) =>
  [{ at: r.requestedAt || r.createdAt, text: "Request sent" }, ...EARLIER_STEPS.filter(([f]) => r[f]).map(([f, text]) => ({ at: r[f], text }))]
    .sort((a, b) => new Date(a.at) - new Date(b.at))
    .map((e) => ({ at: iso(e.at), pkt: pkt(e.at), type: "earlier", text: e.text, actorRole: "system", stage: null, final: null, finalName: null }));

// Timeline texts for the RequestEvent types the engine writes.
const ACTION_TEXT = {
  // Streak Parent Campaign (FD 11)
  v2_campaign_created: "Campaign created",
  v2_campaign_cd_reached: "Campaign Deadline reached: awaiting the seeker's decision",
  v2_campaign_extend: "Campaign extended",
  v2_campaign_unlimited: "Campaign made Unlimited",
  v2_campaign_end: "Campaign ended",
  v2_campaign_final: "Campaign final status recorded",
  v2_campaign_units_added: "Units added",
  v2_campaign_units_removed: "Units removed",
  v2_campaign_checkin: "Check-in answered: still needed",
  v2_campaign_checkin_prompt: "Check-in sent",
  v2_campaign_checkin_second_prompt: "Second check-in sent",
  v2_campaign_frozen: "Frozen: campaign decision pending",
  v2_campaign_renewed: "Renewed by a campaign extension",
  v2_campaign_ended: "Ended: Campaign Ended",
  v2_campaign_unit_removed: "Ended by Adjust Units",
  // Appointment (FD 10)
  v2_t4_lapse: "Response time (T4) ended: awaiting the seeker's decision",
  v2_choose_opens: "Choose window opened (48h before the date)",
  v2_appt_cutoff: "Cutoff reached: Appointment Window Closed",
  v2_appt_date_passed: "Date ended while on hold: Appointment Date Passed",
  v2_appointment_date_changed: "Appointment date changed",
  v2_created: "Request sent",
  v2_request_edited: "Request edited (notes or location)",
  v2_donor_rated: "Seeker rated the donor",
  // The parties' actions
  v2_accept: "Donor accepted",
  v2_cant_help_now: "Donor can't help now",
  v2_cancel_request: "Seeker cancelled the request",
  v2_remove: "Seeker removed the request",
  v2_extend_24h: "Seeker added 24 hours",
  v2_make_unlimited: "Seeker made the request Unlimited",
  v2_checkin_still_needed: "Check-in answered: still needed",
  v2_checkin_no_longer_needed: "Check-in answered: no longer needed",
  v2_find_more_donors: "Seeker chose Find More Donors",
  v2_no_longer_need: "Seeker no longer needs this donor",
  v2_keep: "Seeker kept this donor",
  v2_choose: "Donor chose the seeker",
  v2_confirm_arrangement: "Seeker confirmed the arrangement",
  v2_cancel_selection: "Donor cancelled the selection",
  v2_cant_proceed: "Donor can't proceed",
  v2_cancel_arrangement: "Seeker cancelled the arrangement",
  v2_donation_didnt_happen: "Seeker: the donation didn't happen",
  v2_i_have_donated: "Donor: I have donated blood",
  v2_extend_start_time: "Seeker extended the start time",
  v2_donation_started: "Donor started the donation",
  v2_mark_complete: "Seeker marked the donation as complete",
  v2_remind_seeker: "Donor reminded the seeker",
  v2_release: "Donor released the request",
  // Timers
  v2_t1_lapse: "Response time ended: awaiting the seeker's decision",
  v2_pending_decision_lapse: "No decision within 12 hours",
  v2_post_accept_lapse: "Time to choose ended: awaiting the seeker's decision",
  v2_a2_lapse: "No decision about this donor within 12 hours",
  v2_t2_lapse: "Confirmation time ended",
  v2_t3_lapse: "Start deadline passed",
  v2_d9_lapse: "72 hours without an outcome: Needs Attention",
  v2_fail_lapse: "Failure report not answered within 24 hours: Needs Attention",
  v2_checkin_prompt: "Check-in sent",
  v2_checkin_second_prompt: "Second check-in sent",
  v2_checkin_unanswered: "Check-ins not answered",
  hidden_from_list: "Hidden from this person's own list",
  v2_problem_report: "Problem reported to Support",
};
function eventText(e) {
  if (e.type === "v2_created" && e.data && e.data.addedToUnit) return "Request sent (another donor for the same unit)";
  if (ACTION_TEXT[e.type]) return ACTION_TEXT[e.type];
  const m = /^v2_(hold|resume|end)_(.+)$/.exec(e.type || "");
  if (m) return `${m[1] === "hold" ? "Put on hold" : m[1] === "resume" ? "Hold cleared" : "Ended"}: ${nameOf(m[2]) || m[2]}`;
  // v2_<action> (a user's tap) or v2_<trigger> (a timer): humanised name
  const a = /^v2_(.+)$/.exec(e.type || "");
  if (a) return a[1].replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  return e.type;
}

/** The full timeline of one card, oldest first. */
function timeline(events) {
  return [...events]
    .sort((a, b) => new Date(a.at) - new Date(b.at))
    .map((e) => ({
      at: iso(e.at),
      pkt: pkt(e.at),
      type: e.type,
      text: eventText(e),
      actorRole: e.actorRole,
      stage: (e.data && (e.data.stage || e.data.to)) || null,
      final: (e.data && e.data.final) || null,
      finalName: nameOf(e.data && e.data.final),
    }));
}

/** Counters for the dashboard: open by stage, held, Needs Attention, ended by status. */
function counters(rows) {
  const out = { open: 0, onHold: 0, needsAttention: 0, byStage: {}, endedByStatus: {} };
  for (const r of rows) {
    if (r.final) {
      out.endedByStatus[r.final.status] = (out.endedByStatus[r.final.status] || 0) + 1;
      continue;
    }
    out.open += 1;
    if (r.held) out.onHold += 1;
    if (r.needsAttention) out.needsAttention += 1;
    out.byStage[r.stage] = (out.byStage[r.stage] || 0) + 1;
  }
  return out;
}

/** The names the dashboard's filters show, in lifecycle order. */
const FILTER_NAMES = { stages: fixture.stages.map(({ key, name }) => ({ key, name })), finals: fixture.finals.map(({ key, name }) => ({ key, name })) };

module.exports = { ACTION_TEXT, FILTER_NAMES, ADMIN_FILTERS, adminFilter, adminRow, timeline, earlierTimeline, counters, eventText, nameOf };
