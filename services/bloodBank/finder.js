// What people see when they look for blood: which banks to try for a blood group and
// component, whether a bank is open, and one bank's page. Levels are never numbers, and a
// level that staff haven't touched for a day isn't shown as current: people are told to ask.
const Profile = require("../../models/bloodBankProfileModel");
const { BLOOD_GROUPS, COMPONENTS } = require("../../models/bloodBatchModel");
const { publicListing } = require("../organizations/listing");
const { DAYS } = require("../organizations/validation");
const { PUBLIC_COMPONENTS } = require("./levels");

const FRESH_MS = 24 * 3600 * 1000;
const PKT = 5 * 3600 * 1000;
const RANK = ["low", "medium", "high"];

/** The blood a person is looking for, or null. Without a component: whole blood or red cells. */
function wanted(query = {}) {
  if (!BLOOD_GROUPS.includes(query.bloodGroup)) return null;
  return { bloodGroup: query.bloodGroup, components: COMPONENTS.includes(query.component) ? [query.component] : PUBLIC_COMPONENTS };
}

/** Today, yesterday and the minute of the day in Pakistan. */
function clock(now) {
  const at = new Date(now + PKT);
  const day = (at.getUTCDay() + 6) % 7; // DAYS starts on Monday
  return { today: DAYS[day], yesterday: DAYS[(day + 6) % 7], minute: at.getUTCHours() * 60 + at.getUTCMinutes() };
}

/** Whether a bank is open now, or null when its hours aren't known. */
function isOpen(l, now = Date.now()) {
  const { today, yesterday, minute } = clock(now);
  const on = (day) => !(l.operatingDays && l.operatingDays.length) || l.operatingDays.includes(day);
  if (l.open24h) return on(today);
  const { openMinutes: from, closeMinutes: to } = l;
  if (from == null || to == null) return null;
  if (from < to) return on(today) && minute >= from && minute < to;
  // Open past midnight: the early hours belong to the day before.
  return (on(today) && minute >= from) || (on(yesterday) && minute < to);
}

/** The same question as a database filter. */
function openFilter(now) {
  const { today, yesterday, minute } = clock(now);
  const on = (day) => ({ $or: [{ operatingDays: day }, { operatingDays: { $size: 0 } }, { operatingDays: null }] });
  const sameDay = { $lt: ["$openMinutes", "$closeMinutes"] };
  const overnight = { $gte: ["$openMinutes", "$closeMinutes"] };
  const hours = { open24h: { $ne: true }, openMinutes: { $type: "number" }, closeMinutes: { $type: "number" } };
  return {
    $or: [
      { open24h: true, ...on(today) },
      { ...hours, $and: [on(today), { openMinutes: { $lte: minute } }, { $expr: sameDay }, { closeMinutes: { $gt: minute } }] },
      { ...hours, $and: [on(today), { openMinutes: { $lte: minute } }, { $expr: overnight }] },
      { ...hours, $and: [on(yesterday), { closeMinutes: { $gt: minute } }, { $expr: overnight }] },
    ],
  };
}

/** The filters behind a search. */
async function filters(query, now = Date.now()) {
  const and = [];
  const want = wanted(query);
  if (want) {
    and.push({
      $or: [
        { levels: { $elemMatch: { bloodGroup: want.bloodGroup, component: { $in: want.components } } } },
        // Nobody updated these lately, so they may have it: worth a call.
        { stockUpdatedAt: null },
        { stockUpdatedAt: { $lte: new Date(now - FRESH_MS) } },
      ],
    });
  }
  // Only banks that work with the component at all.
  if (COMPONENTS.includes(query.component)) and.push({ branchId: { $in: await Profile.distinct("_id", { components: query.component }) } });
  if (query.openNow === "1") and.push(openFilter(now));
  return and;
}

/** A listing as people see it. With a blood group, `availability` answers for that blood. */
function view(listing, query = {}, now = Date.now()) {
  const out = publicListing(listing);
  const fresh = !!listing.stockUpdatedAt && now - new Date(listing.stockUpdatedAt).getTime() < FRESH_MS;
  out.levels = listing.levels || [];
  out.stockFresh = fresh;
  out.openNow = isOpen(listing, now);
  const want = wanted(query);
  if (want) {
    const found = out.levels.filter((l) => l.bloodGroup === want.bloodGroup && want.components.includes(l.component)).map((l) => RANK.indexOf(l.level));
    out.availability = !fresh ? "ask" : found.length ? RANK[Math.max(...found)] : "none";
  }
  return out;
}

/** What a bank's page tells about its services. The doctor's name stays with the reviewers. */
async function services(branchId) {
  const p = (await Profile.findById(branchId).lean()) || {};
  return {
    components: p.components || [],
    facilities: p.facilities || [],
    hospitalBased: p.hospitalBased ?? null,
    parentHospital: p.parentHospital || "",
    email: p.email || "",
    website: p.website || "",
    secondPhone: p.secondPhone || "",
  };
}

module.exports = { FRESH_MS, filters, openFilter, isOpen, view, services };
