// Requests screens and the Home dock of the new Request Lifecycle (Step 8).
// Pure functions over card views (view.js), so the app shows exactly what the
// server decided (D-55 B, Q-SYS-1).
//
//  - Active / History tabs, chips with counts (UI/UX G.2) and the History filter
//    groups (N-3, G.3). Groups are filter labels; every card keeps its exact status.
//  - "Needs you" (N-4): the user has an enabled action of the kind listed in F.
//  - Sort (G.4): needs action first (default), deadline soonest, newest, oldest.
//  - Home summary (F, N-6): counts and the dock's top item, by the F priority order.
const { STAGE } = require("./statuses");

// What counts as "your action needed" (UI/UX F, Seeker vs donor).
const NEEDS_YOU = {
  seeker: new Set(["confirm_arrangement", "keep", "extend_24h", "mark_complete", "checkin_still_needed"]),
  donor: new Set(["accept", "choose", "donation_started"]),
};

const ACTIVE_CHIPS = ["all", "needs_you", "pending", "accepted", "seeker_selected", "arrangement_confirmed", "donation_started", "needs_attention", "on_hold"];

// N-3 / G.3: History filter groups.
const HISTORY_GROUPS = {
  completed: ["completed_seeker_confirmed", "completed_admin_verified"],
  not_completed: ["donation_not_started", "donation_not_completed"],
  unverified: ["closed_unverified"],
  cancelled_ended: ["cancelled_by_seeker", "ended_by_seeker", "arrangement_cancelled", "campaign_ended", "account_closed"],
  declined_released: ["rejected", "withdrawn", "released"],
  timed_out: ["expired", "confirmation_time_ended", "appointment_window_closed", "appointment_date_passed"],
  filled_elsewhere: ["unit_filled", "donor_donated_elsewhere"],
};
const HISTORY_CHIPS = ["all", ...Object.keys(HISTORY_GROUPS)];
const groupOf = (status) => Object.keys(HISTORY_GROUPS).find((g) => HISTORY_GROUPS[g].includes(status)) || null;

const SORTS = ["needs_action", "deadline", "newest", "oldest"];
const METHODS = ["simple", "streak", "appointment"];

const needsYou = (v) => !v.final && v.allowedActions.some((a) => a.enabled && NEEDS_YOU[v.role].has(a.action));
const isHeldView = (v) => !v.final && v.holdReasons.length > 0;

/** The chips one active card falls under (besides "all"). */
function activeChipsOf(v) {
  const chips = [];
  if (needsYou(v)) chips.push("needs_you");
  if (isHeldView(v)) chips.push("on_hold");
  else if (ACTIVE_CHIPS.includes(v.stage)) chips.push(v.stage);
  return chips;
}
const historyChipsOf = (v) => {
  const g = v.final && groupOf(v.final.status);
  return g ? [g] : [];
};

const ms = (iso) => (iso ? new Date(iso).getTime() : null);
const deadlineMs = (v) => (v.deadline ? ms(v.deadline.at) : Infinity);

// F priority: 1. your action, nearest deadline first; 2. Needs Attention;
// 3. waiting on the other party, nearest deadline first; 4. On Hold.
function priorityRank(v) {
  if (needsYou(v)) return 0;
  if (v.stage === STAGE.NEEDS_ATTENTION && !isHeldView(v)) return 1;
  if (isHeldView(v)) return 3;
  return 2;
}
const byPriority = (a, b) => priorityRank(a) - priorityRank(b) || deadlineMs(a) - deadlineMs(b) || ms(b.createdAt) - ms(a.createdAt);
const SORTERS = {
  needs_action: byPriority,
  deadline: (a, b) => deadlineMs(a) - deadlineMs(b) || ms(b.createdAt) - ms(a.createdAt),
  newest: (a, b) => ms(b.createdAt) - ms(a.createdAt),
  oldest: (a, b) => ms(a.createdAt) - ms(b.createdAt),
};
// History is ordered by when the card ended, newest first, unless asked otherwise.
const historyDefault = (a, b) => ms(b.final.at) - ms(a.final.at);

/** Parses the query of GET /cards. Unknown values fall back to the defaults. */
function parseListQuery(q = {}) {
  const tab = q.tab === "history" ? "history" : "active";
  const chips = tab === "history" ? HISTORY_CHIPS : ACTIVE_CHIPS;
  const methods = String(q.method || "")
    .split(",")
    .map((m) => m.trim())
    .filter((m) => METHODS.includes(m));
  const days = Number(q.days);
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 20, 1), 50);
  const offset = Math.max(parseInt(q.cursor, 10) || 0, 0);
  return {
    role: q.role === "donor" ? "donor" : "seeker",
    tab,
    chip: chips.includes(q.chip) ? q.chip : null, // null = the N-4 default
    sort: SORTS.includes(q.sort) ? q.sort : null,
    methods,
    from: q.from && !Number.isNaN(Date.parse(q.from)) ? new Date(q.from) : Number.isFinite(days) && days > 0 ? { days } : null,
    to: q.to && !Number.isNaN(Date.parse(q.to)) ? new Date(q.to) : null,
    search: String(q.q || "").trim().toLowerCase().slice(0, 60),
    limit,
    offset,
  };
}

/**
 * One page of the Requests screen. `views` are all of the user's card views for
 * the role (active and final). Returns the page, the chip counts (empty chips are
 * left out), the tab counts and the chip actually applied.
 */
function listPage(views, query, now = new Date()) {
  const active = views.filter((v) => !v.final);
  const history = views.filter((v) => v.final);
  const inTab = query.tab === "history" ? history : active;

  // Method, date and search narrow the list before chips are counted (G.4).
  const from = query.from && query.from.days ? new Date(now.getTime() - query.from.days * 86400000) : query.from;
  const narrowed = inTab.filter((v) => {
    if (query.methods.length && !query.methods.includes(v.method)) return false;
    const t = ms(v.createdAt);
    if (from && t < from.getTime()) return false;
    if (query.to && t > query.to.getTime()) return false;
    if (query.search) {
      const hay = [v.seeker.name, v.donor && v.donor.name, v.location.city, v.bloodGroup].filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(query.search)) return false;
    }
    return true;
  });

  const chipsOf = query.tab === "history" ? historyChipsOf : activeChipsOf;
  const counts = { all: narrowed.length };
  for (const v of narrowed) for (const c of chipsOf(v)) counts[c] = (counts[c] || 0) + 1;
  const order = query.tab === "history" ? HISTORY_CHIPS : ACTIVE_CHIPS;
  const chipCounts = order.filter((c) => c === "all" || counts[c]).map((c) => ({ chip: c, count: counts[c] || 0 }));

  // N-4: "Needs you" by default only when something waits; otherwise "All".
  const chip = query.chip || (query.tab === "active" && counts.needs_you ? "needs_you" : "all");
  const shown = chip === "all" ? narrowed : narrowed.filter((v) => chipsOf(v).includes(chip));
  const sorter = query.sort ? SORTERS[query.sort] : query.tab === "history" ? historyDefault : byPriority;
  const sorted = [...shown].sort(sorter);
  const items = sorted.slice(query.offset, query.offset + query.limit);
  const next = query.offset + query.limit < sorted.length ? String(query.offset + query.limit) : null;

  return {
    tab: query.tab,
    chip,
    sort: query.sort || (query.tab === "history" ? "ended" : "needs_action"),
    tabs: { active: active.length, history: history.length },
    chips: chipCounts,
    total: sorted.length,
    items: items.map((v) => ({ ...v, needsYou: needsYou(v), historyGroup: v.final ? groupOf(v.final.status) : null })),
    nextCursor: next,
  };
}

/**
 * Home dock summary for one role (F, N-1, N-6). Items are cards; a Streak card
 * carries its campaign, and the seeker's active count counts a campaign once.
 */
function homeSummary(views, role) {
  const active = views.filter((v) => !v.final).sort(byPriority);
  const top = active[0] || null;
  const needs = active.filter(needsYou);
  const committed = role === "donor" ? active.find((v) => [STAGE.SEEKER_SELECTED, STAGE.ARRANGEMENT_CONFIRMED, STAGE.DONATION_STARTED, STAGE.NEEDS_ATTENTION].includes(v.stage)) : null;
  const group = (v) => (needsYou(v) ? "needs_you" : isHeldView(v) ? "on_hold" : "in_progress");
  const rest = active.filter((v) => v !== committed);
  // N-6: a Streak campaign is ONE active request on Seeker Home; a donor counts their own cards.
  const activeCount = role === "seeker" ? new Set(active.map((v) => (v.method === "streak" ? `c:${v.requestId}` : v.id))).size : active.length;
  return {
    role,
    activeCount,
    needsYouCount: needs.length,
    // Seeker Home "Fulfilled" stat (D): completed cards of this role
    completedCount: views.filter((v) => v.final && HISTORY_GROUPS.completed.includes(v.final.status)).length,
    top: top ? { ...top, needsYou: needsYou(top) } : null,
    // F: "swipe the dock sideways to step through the Needs you items"
    needsYou: needs.map((v) => v.id),
    // Donor (E, 11): the commitment pinned on top, held cards grouped under it
    commitment: committed ? { ...committed, needsYou: needsYou(committed) } : null,
    groups: {
      needs_you: rest.filter((v) => group(v) === "needs_you").map((v) => ({ ...v, needsYou: true })),
      in_progress: rest.filter((v) => group(v) === "in_progress").map((v) => ({ ...v, needsYou: false })),
      on_hold: rest.filter((v) => group(v) === "on_hold").map((v) => ({ ...v, needsYou: false })),
    },
    // Donor tiles (E): Need your reply · Waiting on seeker · On Hold · Completed
    tiles:
      role === "donor"
        ? {
            needs_reply: needs.length,
            waiting_on_seeker: active.filter((v) => !needsYou(v) && !isHeldView(v)).length,
            on_hold: active.filter(isHeldView).length,
            completed: views.filter((v) => v.final && HISTORY_GROUPS.completed.includes(v.final.status)).length,
          }
        : null,
  };
}

module.exports = { NEEDS_YOU, ACTIVE_CHIPS, HISTORY_CHIPS, HISTORY_GROUPS, groupOf, needsYou, activeChipsOf, parseListQuery, listPage, homeSummary };
