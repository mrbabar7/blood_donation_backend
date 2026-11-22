// Pagination for the Requests tab (seeker "Active / History", donor "Waiting / Accepted / History").
//
// Each tab is one server-side list. A tab is made of one or more RANKS: rank 0 is listed in full
// (newest first) before rank 1 starts. The seeker's Active tab uses two ranks - "in progress"
// (accepted family) then "waiting" (pending) - so the app's two groups never interleave across
// pages. Within a rank the order is (createdAt desc, _id desc), the _id being the deterministic
// tie-breaker.
//
// Cursor: "<rank>.<epoch ms>_<24-hex id>" = the last row of the previous page. Value based, so a
// request changing status while the user pages never skips or repeats another row.
//
// Pure (no Mongoose): the controllers inject `findRows`, so this runs under plain `node --test`.
const { STATUS, ACTIVE_STATUSES, ACCEPTED_FAMILY } = require("../services/donationLifecycle/constants");
const { encodeCursor } = require("./chatPagination");

const REQUEST_PAGE = { fallback: 10, max: 30 };

const CURSOR_RE = /^(\d)\.(\d{1,15})_([a-f\d]{24})$/i;

function encodeRankedCursor(rank, createdAt, id) {
  const base = encodeCursor(createdAt, id); // "<ms>_<id>" (null if invalid)
  return base ? `${rank}.${base}` : null;
}

function decodeRankedCursor(raw) {
  if (typeof raw !== "string") return null;
  const m = CURSOR_RE.exec(raw.trim());
  return m ? { rank: Number(m[1]), ms: Number(m[2]), id: m[3].toLowerCase() } : null;
}

// ---- Tab definitions (the ONLY place a tab's statuses are listed) -----------------------------
// `ranks`: Mongo status filters, in display order. `count`: filter for the tab's total.
const SEEKER_TABS = Object.freeze({
  active: {
    ranks: [{ status: { $in: [...ACCEPTED_FAMILY] } }, { status: STATUS.PENDING }],
    count: { status: { $in: [...ACTIVE_STATUSES] } },
  },
  // cancelled_by_seeker is a legacy value the app never lists for seekers.
  history: {
    ranks: [{ status: { $nin: [...ACTIVE_STATUSES, STATUS.CANCELLED_BY_SEEKER] } }],
    count: { status: { $nin: [...ACTIVE_STATUSES, STATUS.CANCELLED_BY_SEEKER] } },
  },
});

const DONOR_TABS = Object.freeze({
  waiting: { ranks: [{ status: STATUS.PENDING }], count: { status: STATUS.PENDING } },
  accepted: {
    ranks: [{ status: { $in: [...ACCEPTED_FAMILY] } }],
    count: { status: { $in: [...ACCEPTED_FAMILY] } },
  },
  // $nin (not an enumerated list) so a status added later still shows up in History.
  history: {
    ranks: [{ status: { $nin: [STATUS.PENDING, ...ACCEPTED_FAMILY] } }],
    count: { status: { $nin: [STATUS.PENDING, ...ACCEPTED_FAMILY] } },
  },
});

/**
 * One page of a tab. `findRows({ rankFilter, before, limit })` must return up to `limit` rows of
 * that rank, newest first, strictly older than `before` ({ms, id}) when given.
 * Returns { items, hasMore, nextCursor }; items are in display order.
 */
async function fetchRankedPage({ findRows, ranks, cursor, limit }) {
  const want = limit + 1; // the extra row only proves that more exist
  const collected = [];
  const startRank = cursor ? cursor.rank : 0;
  for (let rank = startRank; rank < ranks.length && collected.length < want; rank++) {
    const rows = await findRows({
      rankFilter: ranks[rank],
      before: cursor && rank === cursor.rank ? cursor : null,
      limit: want - collected.length,
    });
    for (const doc of rows) collected.push({ doc, rank });
  }
  const hasMore = collected.length > limit;
  const page = hasMore ? collected.slice(0, limit) : collected;
  const last = page[page.length - 1];
  return {
    items: page.map((p) => p.doc),
    hasMore,
    nextCursor: hasMore && last ? encodeRankedCursor(last.rank, last.doc.createdAt, last.doc._id) : null,
  };
}

module.exports = {
  REQUEST_PAGE,
  SEEKER_TABS,
  DONOR_TABS,
  encodeRankedCursor,
  decodeRankedCursor,
  fetchRankedPage,
};
