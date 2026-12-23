// Pakistan time (PKT, UTC+05:00, no daylight saving). Times are stored in UTC;
// these helpers give the PKT calendar day and clock the documents use for display
// and for calendar rules (FD 6.5). Pure functions, no dependencies.
const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const toDate = (d) => (d instanceof Date ? d : new Date(d));

/** { year, month (1-12), day, hour, minute } of the instant in PKT. */
function pktParts(d) {
  const t = new Date(toDate(d).getTime() + PKT_OFFSET_MS);
  return {
    year: t.getUTCFullYear(),
    month: t.getUTCMonth() + 1,
    day: t.getUTCDate(),
    hour: t.getUTCHours(),
    minute: t.getUTCMinutes(),
  };
}

/** "YYYY-MM-DD" of the PKT calendar day containing the instant. */
function pktDateKey(d) {
  const p = pktParts(d);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** The UTC instant at which the PKT day containing `d` starts. */
function startOfPktDay(d) {
  const t = toDate(d).getTime() + PKT_OFFSET_MS;
  return new Date(Math.floor(t / DAY_MS) * DAY_MS - PKT_OFFSET_MS);
}

/** The UTC instant at which the PKT day containing `d` ends (start of the next day). */
function endOfPktDay(d) {
  return new Date(startOfPktDay(d).getTime() + DAY_MS);
}

/** "3:05 PM" in PKT. */
function formatPktClock(d) {
  const { hour, minute } = pktParts(d);
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}

module.exports = { PKT_OFFSET_MS, pktParts, pktDateKey, startOfPktDay, endOfPktDay, formatPktClock };
