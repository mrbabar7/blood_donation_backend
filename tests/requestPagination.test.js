const test = require("node:test");
const assert = require("node:assert/strict");
const {
  SEEKER_TABS,
  DONOR_TABS,
  REQUEST_PAGE,
  encodeRankedCursor,
  decodeRankedCursor,
  fetchRankedPage,
} = require("../utils/requestPagination");
const { parseLimit } = require("../utils/chatPagination");
const { ACTIVE_STATUSES, ACCEPTED_FAMILY, STATUS } = require("../services/donationLifecycle/constants");

const hex = (n) => n.toString(16).padStart(24, "0");
const row = (n, status, ms = 1_000_000 + n * 1000) => ({ _id: hex(n), status, createdAt: new Date(ms) });

// In-memory stand-in for DonationRequest.find(...).sort({createdAt:-1,_id:-1}).limit(n)
const finder = (all) => async ({ rankFilter, before, limit }) => {
  const match = (r) => {
    const s = rankFilter.status;
    if (typeof s === "string") return r.status === s;
    if (s.$in) return s.$in.includes(r.status);
    if (s.$nin) return !s.$nin.includes(r.status);
    return true;
  };
  return all
    .filter(match)
    .filter((r) => !before || +r.createdAt < before.ms || (+r.createdAt === before.ms && r._id < before.id))
    .sort((a, b) => b.createdAt - a.createdAt || (a._id < b._id ? 1 : -1))
    .slice(0, limit);
};

const pageAll = async (all, ranks, limit) => {
  let cursor = null;
  const pages = [];
  for (let i = 0; i < 50; i++) {
    const p = await fetchRankedPage({ findRows: finder(all), ranks, cursor, limit });
    pages.push(p);
    if (!p.hasMore) break;
    cursor = decodeRankedCursor(p.nextCursor);
    assert.ok(cursor, "cursor must decode");
  }
  return pages;
};

test("page size preset is 10 by default and capped", () => {
  assert.equal(parseLimit("", REQUEST_PAGE), null);
  assert.equal(parseLimit("x", REQUEST_PAGE), 10);
  assert.equal(parseLimit("999", REQUEST_PAGE), 30);
});

test("ranked cursor round-trips and rejects garbage", () => {
  const c = encodeRankedCursor(1, new Date(5000), hex(9));
  assert.equal(c, `1.5000_${hex(9)}`);
  assert.deepEqual(decodeRankedCursor(c), { rank: 1, ms: 5000, id: hex(9) });
  for (const bad of [undefined, null, "", "5000_" + hex(9), "x.5000_" + hex(9), "1.5000_zz", "10.5000_" + hex(9)])
    assert.equal(decodeRankedCursor(bad), null, String(bad));
});

test("tab definitions cover every status exactly once per role", () => {
  const all = Object.values(STATUS);
  const matches = (tab, s) => {
    const f = tab.count.status;
    return typeof f === "string" ? f === s : f.$in ? f.$in.includes(s) : !f.$nin.includes(s);
  };
  for (const s of all) {
    const donor = Object.entries(DONOR_TABS).filter(([, t]) => matches(t, s)).map(([k]) => k);
    assert.equal(donor.length, 1, `donor: ${s} -> ${donor}`);
    const seeker = Object.entries(SEEKER_TABS).filter(([, t]) => matches(t, s)).map(([k]) => k);
    // seekers never list the legacy cancelled_by_seeker value; everything else is in exactly one tab
    assert.equal(seeker.length, s === STATUS.CANCELLED_BY_SEEKER ? 0 : 1, `seeker: ${s} -> ${seeker}`);
  }
  assert.ok(ACTIVE_STATUSES.every((s) => matches(SEEKER_TABS.active, s)));
  assert.ok(ACCEPTED_FAMILY.every((s) => matches(DONOR_TABS.accepted, s)));
});

test("seeker Active: in-progress rows always precede waiting rows across pages, 10 at a time", async () => {
  const all = [];
  // pending rows are NEWER than the in-progress ones, which a plain createdAt sort would put first
  for (let i = 1; i <= 14; i++) all.push(row(i, i % 2 ? STATUS.LOCKED : STATUS.ACCEPTED, 1000 + i));
  for (let i = 15; i <= 30; i++) all.push(row(i, STATUS.PENDING, 1000 + i));
  const pages = await pageAll(all, SEEKER_TABS.active.ranks, 10);
  assert.deepEqual(pages.map((p) => p.items.length), [10, 10, 10]);
  const ids = pages.flatMap((p) => p.items.map((r) => parseInt(r._id, 16)));
  assert.equal(new Set(ids).size, 30);
  const firstPending = ids.findIndex((n) => n >= 15);
  assert.equal(firstPending, 14, "all 14 in-progress rows first");
  assert.ok(ids.slice(firstPending).every((n) => n >= 15));
  assert.deepEqual(ids.slice(0, 14), Array.from({ length: 14 }, (_, i) => 14 - i)); // newest first
  assert.equal(pages[2].hasMore, false);
  assert.equal(pages[2].nextCursor, null);
});

test("a page that ends exactly at the rank boundary continues into the next rank", async () => {
  const all = [row(1, STATUS.LOCKED), row(2, STATUS.LOCKED), row(3, STATUS.PENDING), row(4, STATUS.PENDING)];
  const pages = await pageAll(all, SEEKER_TABS.active.ranks, 2);
  assert.deepEqual(pages.map((p) => p.items.map((r) => parseInt(r._id, 16))), [[2, 1], [4, 3]]);
  assert.equal(pages[0].hasMore, true);
  assert.equal(pages[1].hasMore, false);
});

test("identical timestamps use the id tie-breaker (no skips or repeats)", async () => {
  const all = Array.from({ length: 25 }, (_, i) => row(i + 1, STATUS.COMPLETED, 5000));
  const pages = await pageAll(all, SEEKER_TABS.history.ranks, 10);
  const ids = pages.flatMap((p) => p.items.map((r) => r._id));
  assert.equal(new Set(ids).size, 25);
  assert.deepEqual(ids, Array.from({ length: 25 }, (_, i) => hex(25 - i)));
});

test("a request changing status between pages never skips another row", async () => {
  const all = Array.from({ length: 12 }, (_, i) => row(i + 1, STATUS.COMPLETED));
  const first = await fetchRankedPage({ findRows: finder(all), ranks: SEEKER_TABS.history.ranks, cursor: null, limit: 5 });
  assert.deepEqual(first.items.map((r) => parseInt(r._id, 16)), [12, 11, 10, 9, 8]);
  // row 12 (already shown) is re-opened and row 3 (not shown yet) moves to an active status
  all.find((r) => r._id === hex(12)).status = STATUS.LOCKED;
  all.find((r) => r._id === hex(3)).status = STATUS.PENDING;
  const second = await fetchRankedPage({ findRows: finder(all), ranks: SEEKER_TABS.history.ranks, cursor: decodeRankedCursor(first.nextCursor), limit: 10 });
  assert.deepEqual(second.items.map((r) => parseInt(r._id, 16)), [7, 6, 5, 4, 2, 1]);
});

test("donor tabs: waiting / accepted / history each page independently", async () => {
  const all = [];
  for (let i = 1; i <= 12; i++) all.push(row(i, STATUS.PENDING));
  for (let i = 13; i <= 17; i++) all.push(row(i, i % 2 ? STATUS.LOCKED : STATUS.DONATION_AGREED));
  for (let i = 18; i <= 40; i++) all.push(row(i, i % 3 ? STATUS.EXPIRED : STATUS.DONOR_UNABLE));
  const w = await pageAll(all, DONOR_TABS.waiting.ranks, 10);
  const a = await pageAll(all, DONOR_TABS.accepted.ranks, 10);
  const h = await pageAll(all, DONOR_TABS.history.ranks, 10);
  assert.deepEqual([w.length, a.length, h.length], [2, 1, 3]);
  assert.equal(w.flatMap((p) => p.items).length, 12);
  assert.equal(a.flatMap((p) => p.items).length, 5);
  assert.equal(h.flatMap((p) => p.items).length, 23);
  assert.ok(h.flatMap((p) => p.items).every((r) => ![STATUS.PENDING, ...ACCEPTED_FAMILY].includes(r.status)));
});

test("empty tab and an out-of-range cursor rank end cleanly", async () => {
  assert.deepEqual(await fetchRankedPage({ findRows: finder([]), ranks: DONOR_TABS.waiting.ranks, cursor: null, limit: 10 }), { items: [], hasMore: false, nextCursor: null });
  const r = await fetchRankedPage({ findRows: finder([row(1, STATUS.PENDING)]), ranks: DONOR_TABS.waiting.ranks, cursor: { rank: 5, ms: 1, id: hex(1) }, limit: 10 });
  assert.deepEqual(r, { items: [], hasMore: false, nextCursor: null });
});
