const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseLimit,
  encodeCursor,
  decodeCursor,
  olderThanFilter,
  buildMessagePage,
  buildDescPage,
  paginateConversations,
  CALL_PAGE,
  NOTIFICATION_PAGE,
  CONVERSATION_PAGE,
  MESSAGE_PAGE,
} = require("../utils/chatPagination");

const hex = (n) => n.toString(16).padStart(24, "0");

test("parseLimit: absent keeps legacy behaviour, invalid falls back, large is capped", () => {
  assert.equal(parseLimit(undefined, CONVERSATION_PAGE), null);
  assert.equal(parseLimit("", CONVERSATION_PAGE), null);
  assert.equal(parseLimit("10", CONVERSATION_PAGE), 10);
  assert.equal(parseLimit("abc", CONVERSATION_PAGE), 10);
  assert.equal(parseLimit("0", MESSAGE_PAGE), 25);
  assert.equal(parseLimit("-5", MESSAGE_PAGE), 25);
  assert.equal(parseLimit("9999", MESSAGE_PAGE), 50);
});

test("cursor round-trips and rejects garbage", () => {
  const c = encodeCursor("2026-01-02T03:04:05.678Z", hex(255));
  assert.equal(c, `${Date.parse("2026-01-02T03:04:05.678Z")}_${hex(255)}`);
  assert.deepEqual(decodeCursor(c), { ms: Date.parse("2026-01-02T03:04:05.678Z"), id: hex(255) });
  for (const bad of [undefined, null, "", "abc", "123_xyz", "-1_" + hex(1), "1_" + hex(1) + "0", { a: 1 }]) {
    assert.equal(decodeCursor(bad), null, String(bad));
  }
  assert.equal(encodeCursor("not a date", hex(1)), null);
});

test("olderThanFilter builds a (createdAt, _id) tie-break condition", () => {
  const cur = { ms: 1000, id: hex(7) };
  const f = olderThanFilter(cur, (id) => `OID(${id})`);
  assert.deepEqual(f, {
    $or: [
      { createdAt: { $lt: new Date(1000) } },
      { createdAt: new Date(1000), _id: { $lt: `OID(${hex(7)})` } },
    ],
  });
});

test("buildMessagePage returns chronological order and a cursor only when more exist", () => {
  const rows = [5, 4, 3, 2].map((i) => ({ _id: hex(i), createdAt: new Date(i * 1000) })); // newest first, limit+1 = 4
  const p = buildMessagePage(rows, 3);
  assert.deepEqual(p.items.map((m) => m._id), [hex(3), hex(4), hex(5)]);
  assert.equal(p.hasMore, true);
  assert.equal(p.nextCursor, `${3000}_${hex(3)}`);

  const last = buildMessagePage(rows.slice(0, 3), 3);
  assert.equal(last.hasMore, false);
  assert.equal(last.nextCursor, null);
  assert.equal(last.items.length, 3);

  const empty = buildMessagePage([], 3);
  assert.deepEqual(empty, { items: [], hasMore: false, nextCursor: null });
});

const mk = (n, ms) => ({ otherUserId: hex(n), ms });

test("paginateConversations: pages of 10, newest first, no overlap, no gaps", () => {
  const all = Array.from({ length: 25 }, (_, i) => mk(i + 1, 1_000_000 + i * 10));
  const seen = [];
  let cursor = null;
  let pages = 0;
  for (;;) {
    const r = paginateConversations(all, { limit: 10, cursor });
    assert.ok(r.page.length <= 10);
    seen.push(...r.page.map((s) => s.otherUserId));
    pages++;
    if (!r.hasMore) {
      assert.equal(r.nextCursor, null);
      break;
    }
    cursor = decodeCursor(r.nextCursor);
    assert.ok(cursor);
  }
  assert.equal(pages, 3);
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen).size, 25);
  assert.equal(seen[0], hex(25)); // newest first
  assert.equal(seen[24], hex(1));
});

test("paginateConversations: identical timestamps use the id tie-breaker deterministically", () => {
  const all = Array.from({ length: 7 }, (_, i) => mk(i + 1, 5000)); // all tied
  const a = paginateConversations(all, { limit: 3, cursor: null });
  const b = paginateConversations(all, { limit: 3, cursor: decodeCursor(a.nextCursor) });
  const c = paginateConversations(all, { limit: 3, cursor: decodeCursor(b.nextCursor) });
  const ids = [...a.page, ...b.page, ...c.page].map((s) => s.otherUserId);
  assert.deepEqual(ids, [7, 6, 5, 4, 3, 2, 1].map(hex));
  assert.equal(c.hasMore, false);
});

test("paginateConversations: cursor survives a conversation moving to the top mid-paging", () => {
  const all = Array.from({ length: 6 }, (_, i) => mk(i + 1, 1000 + i));
  const first = paginateConversations(all, { limit: 3, cursor: null });
  assert.deepEqual(first.page.map((s) => s.otherUserId), [6, 5, 4].map(hex));
  // conversation #1 receives a message and jumps ahead of everything
  all[0] = mk(1, 9999);
  const second = paginateConversations(all, { limit: 3, cursor: decodeCursor(first.nextCursor) });
  // value-based cursor: nothing after the cursor is skipped (#2, #3 still arrive)
  assert.deepEqual(second.page.map((s) => s.otherUserId), [3, 2].map(hex));
  assert.equal(second.hasMore, false);
});

test("paginateConversations: cursor beyond the end yields an empty final page", () => {
  const all = [mk(1, 10), mk(2, 20)];
  const r = paginateConversations(all, { limit: 10, cursor: { ms: 1, id: hex(1) } });
  assert.deepEqual(r, { page: [], hasMore: false, nextCursor: null });
});

test("buildDescPage keeps newest-first order and points the cursor at the oldest row", () => {
  const rows = [5, 4, 3, 2].map((i) => ({ _id: hex(i), createdAt: new Date(i * 1000) })); // limit + 1
  const p = buildDescPage(rows, 3);
  assert.deepEqual(p.items.map((r) => r._id), [hex(5), hex(4), hex(3)]);
  assert.equal(p.hasMore, true);
  assert.equal(p.nextCursor, `${3000}_${hex(3)}`);
  const end = buildDescPage(rows.slice(0, 3), 3);
  assert.deepEqual([end.hasMore, end.nextCursor, end.items.length], [false, null, 3]);
  assert.deepEqual(buildDescPage([], 3), { items: [], hasMore: false, nextCursor: null });
});

test("calls / notifications page presets: 10-15 by default, capped", () => {
  assert.equal(parseLimit("", CALL_PAGE), null);
  assert.equal(parseLimit("x", CALL_PAGE), 12);
  assert.equal(parseLimit("500", CALL_PAGE), 30);
  assert.equal(parseLimit("x", NOTIFICATION_PAGE), 15);
  assert.equal(parseLimit("500", NOTIFICATION_PAGE), 30);
});
