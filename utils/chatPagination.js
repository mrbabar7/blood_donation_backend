// Pure helpers for chat pagination (no Mongoose / Express imports so they run
// under plain `node --test`, see tests/chatPagination.test.js).
//
// Cursor format: "<epoch ms>_<24-hex id>" — a (timestamp, id) pair. The id is
// the deterministic tie-breaker, so two rows with the same timestamp are never
// skipped or repeated between pages. Cursors are value-based (not offsets), so
// rows inserted/removed while a user is paging do not shift later pages.

const CURSOR_RE = /^(\d{1,15})_([a-f\d]{24})$/i;

const CONVERSATION_PAGE = { fallback: 10, max: 30 };
const MESSAGE_PAGE = { fallback: 25, max: 50 };
// Calls / notifications lists (same cursor format, newest first).
const CALL_PAGE = { fallback: 12, max: 30 };
const NOTIFICATION_PAGE = { fallback: 15, max: 30 };

// Absent / blank -> null (the caller returns the whole list, or uses the fallback).
// Present but invalid -> clamped to the fallback; always capped at `max`.
function parseLimit(raw, { fallback, max }) {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

function encodeCursor(dateLike, id) {
  const ms = new Date(dateLike).getTime();
  if (!Number.isFinite(ms) || id === undefined || id === null) return null;
  return `${ms}_${String(id)}`;
}

function decodeCursor(raw) {
  if (typeof raw !== "string") return null;
  const m = CURSOR_RE.exec(raw.trim());
  if (!m) return null;
  return { ms: Number(m[1]), id: m[2].toLowerCase() };
}

// ---- Messages ---------------------------------------------------------------

// Mongo filter for "strictly older than the cursor" under the sort
// { createdAt: -1, _id: -1 }. `toObjectId` is injected by the controller.
function olderThanFilter(cursor, toObjectId) {
  const at = new Date(cursor.ms);
  return {
    $or: [
      { createdAt: { $lt: at } },
      { createdAt: at, _id: { $lt: toObjectId(cursor.id) } },
    ],
  };
}

// `rowsNewestFirst` holds up to limit + 1 rows (the extra one only proves that
// older rows exist). Returns the page in chronological order (oldest first).
function buildMessagePage(rowsNewestFirst, limit) {
  const hasMore = rowsNewestFirst.length > limit;
  const pageNewestFirst = hasMore ? rowsNewestFirst.slice(0, limit) : rowsNewestFirst;
  const items = pageNewestFirst.slice().reverse();
  const oldest = items[0];
  return {
    items,
    hasMore,
    nextCursor: hasMore && oldest ? encodeCursor(oldest.createdAt, oldest._id) : null,
  };
}

// Newest-first page for lists that are displayed newest first (calls,
// notifications). `rowsNewestFirst` holds up to limit + 1 rows; the extra one
// only proves that older rows exist. nextCursor points at the page's last
// (oldest) row, i.e. "give me everything older than this".
function buildDescPage(rowsNewestFirst, limit) {
  const hasMore = rowsNewestFirst.length > limit;
  const items = hasMore ? rowsNewestFirst.slice(0, limit) : rowsNewestFirst;
  const last = items[items.length - 1];
  return {
    items,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor(last.createdAt, last._id) : null,
  };
}

// ---- Conversations ----------------------------------------------------------

// summaries: [{ otherUserId, ms }] — one per visible conversation.
// Order: newest activity first, ties broken by otherUserId (descending).
function compareConversations(a, b) {
  if (b.ms !== a.ms) return b.ms - a.ms;
  if (a.otherUserId === b.otherUserId) return 0;
  return a.otherUserId < b.otherUserId ? 1 : -1;
}

function paginateConversations(summaries, { limit, cursor }) {
  const sorted = summaries
    .map((s) => ({ ...s, otherUserId: String(s.otherUserId).toLowerCase() }))
    .sort(compareConversations);
  let start = 0;
  if (cursor) {
    // First row strictly after the cursor in the sort order.
    start = sorted.findIndex(
      (s) => compareConversations(s, { ms: cursor.ms, otherUserId: cursor.id }) > 0,
    );
    if (start === -1) start = sorted.length;
  }
  const window = sorted.slice(start, start + limit + 1);
  const hasMore = window.length > limit;
  const page = hasMore ? window.slice(0, limit) : window;
  const last = page[page.length - 1];
  return {
    page,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor(last.ms, last.otherUserId) : null,
  };
}

module.exports = {
  CONVERSATION_PAGE,
  MESSAGE_PAGE,
  CALL_PAGE,
  NOTIFICATION_PAGE,
  parseLimit,
  encodeCursor,
  decodeCursor,
  olderThanFilter,
  buildMessagePage,
  buildDescPage,
  compareConversations,
  paginateConversations,
};
