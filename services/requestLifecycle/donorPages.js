// One page of the donors who can take a request from a seeker now (GET /v2/suggestions):
// Add / Find Another Donor, donor replacement, and the donors of a new request.
//
// Order: the request's city first, then the rest of the province; within each, by
// Seekability (fewest open requests first, D-23 / D-25), then name, then id. MongoDB
// filters, orders and stops at the page size, so the app server never holds more donors
// than it returns. The order is walked in four tiers:
//   0 city, no open request    1 city, with open requests
//   2 elsewhere, none          3 elsewhere, with open requests
// Tiers 0 and 2 follow the index { bloodType, fullName, _id } in small steps and stop once
// the page is full. Tiers 1 and 3 need the count of open requests before they can be ordered, and are
// reached only after every free donor there was listed.
//
// The cursor holds the last donor's place in that order (no offsets), so a donor who
// becomes busy or free between two pages never shifts the others.
const crypto = require("crypto");
const { exactAreaRegex, NEARBY_RADIUS_KM } = require("../../utils/donorMatching");

const DEFAULT_COUNT = 10;
const MAX_COUNT = 20;
/** Beyond this many donors the total is not counted: no request can use more an hour. */
const TOTAL_CAP = 1000;
const EARTH_KM = 6371;
const TIERS = [
  { city: true, busy: false },
  { city: true, busy: true },
  { city: false, busy: false },
  { city: false, busy: true },
];

const parseCount = (v) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(MAX_COUNT, Math.max(1, n)) : DEFAULT_COUNT;
};

// ------------------------------------------------------------------ cursor
/** What the list depends on. A cursor of another list is refused. */
const fingerprint = (spec) =>
  crypto
    .createHash("sha1")
    .update(JSON.stringify([String(spec.seekerUserId), spec.bloodGroup, (spec.city || "").trim().toLowerCase(), (spec.province || "").trim().toLowerCase()]))
    .digest("hex")
    .slice(0, 12);

function encodeCursor(spec, { tier, open, name, id }) {
  return Buffer.from(JSON.stringify({ v: 1, q: fingerprint(spec), t: tier, o: open, n: name, i: String(id) })).toString("base64url");
}

/** The place to go on from: null for the first page, undefined for a cursor that doesn't fit. */
function decodeCursor(spec, cursor) {
  if (cursor == null || cursor === "") return null;
  try {
    const c = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"));
    if (c.v !== 1 || c.q !== fingerprint(spec) || !TIERS[c.t] || !Number.isInteger(c.o) || c.o < 0) return undefined;
    if (typeof c.n !== "string" || typeof c.i !== "string" || !c.i) return undefined;
    return { tier: c.t, open: c.o, name: c.n, id: c.i };
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ query
/**
 * Every rule of requestability.js that a query can hold, plus who may see the donor
 * (FD 15). `exclude`: donors with an open request from this seeker or who refused it in
 * the last 24 hours; `hiddenUsers`: the seeker and blocked users. Sending checks the
 * donor again; this only decides who is listed.
 */
function donorFilter({ bloodGroup, city, near, now }, { exclude = [], hiddenUsers = [] } = {}) {
  const position = near && Number.isFinite(near.lat) && Number.isFinite(near.lng) ? near : null;
  const sameDistrict = city ? { district: exactAreaRegex(city) } : null;
  // "Nearby seekers only": within 15 km when both positions are known, else the same district
  const nearby = [];
  if (position) nearby.push({ geo: { $geoWithin: { $centerSphere: [[position.lng, position.lat], NEARBY_RADIUS_KM / EARTH_KM] } } });
  if (sameDistrict) nearby.push(position ? { ...sameDistrict, geo: null } : sameDistrict);
  return {
    bloodType: bloodGroup,
    userId: { $nin: hiddenUsers },
    ...(exclude.length ? { _id: { $nin: exclude } } : {}),
    isSuspended: { $ne: true },
    isBlacklisted: { $ne: true },
    appearsInPublicSearch: { $ne: false },
    donorType: { $ne: "COMPENSATION" },
    commitmentCardId: null,
    requestRestrictedUntil: { $not: { $gt: now } },
    nextAvailableDate: { $not: { $gt: now } },
    $and: [
      // utils/availabilitySwitch.js: without a stored choice, isAvailable is the choice
      { $or: [{ availabilitySwitch: true }, { availabilitySwitch: null, isAvailable: { $ne: false } }] },
      { $or: [{ visibilityScope: { $nin: ["hidden", "nearby"] } }, ...nearby.map((x) => ({ visibilityScope: "nearby", ...x }))] },
    ],
  };
}

/** The donors of one tier; null when the tier can't hold anyone. */
function tierArea(tier, { city, province }) {
  const inCity = city ? exactAreaRegex(city) : null;
  if (TIERS[tier].city) return inCity ? { district: inCity } : null;
  return { ...(inCity ? { district: { $not: inCity } } : {}), ...(province ? { province: exactAreaRegex(province) } : {}) };
}

const FIELDS = { fullName: 1, bloodType: 1, district: 1, province: 1, location: 1, showExactDistance: 1, nextAvailableDate: 1, availabilitySwitch: 1, isAvailable: 1 };

function tierPipeline(tier, spec, base, { after, take, cards }) {
  const area = tierArea(tier, spec);
  if (!area) return null;
  const { busy } = TIERS[tier];
  const afterName = after && { $or: [{ fullName: { $gt: after.name } }, { fullName: after.name, _id: { $gt: after.id } }] };
  const openCards = (last) => ({
    $lookup: {
      from: cards,
      let: { d: "$_id" },
      pipeline: [
        { $match: { $expr: { $eq: ["$donorId", "$$d"] }, engine: "v2", "lc.final.status": null, "lc.stage": { $in: ["pending", "accepted"] } } },
        ...last,
      ],
      as: "open",
    },
  });
  const match = { ...base, ...area, $and: [...base.$and, ...(afterName && !busy ? [afterName] : [])] };
  // $limit right after the indexed $sort: MongoDB reads these donors and no more
  if (!busy) return [{ $match: match }, { $sort: { fullName: 1, _id: 1 } }, { $limit: take }, openCards([{ $limit: 1 }, { $project: { _id: 1 } }]), { $project: { ...FIELDS, open: 1 } }];
  return [
    { $match: match },
    openCards([{ $group: { _id: "$lc.stage", n: { $sum: 1 } } }]),
    { $match: { "open.0": { $exists: true } } },
    { $project: { ...FIELDS, open: 1, openCount: { $sum: "$open.n" } } },
    ...(after ? [{ $match: { $or: [{ openCount: { $gt: after.open } }, { openCount: after.open, ...afterName }] } }] : []),
    { $sort: { openCount: 1, fullName: 1, _id: 1 } },
    { $limit: take },
  ];
}

/** Up to `take` donors of a tier, in its order. */
async function readTier(aggregate, tier, spec, base, { after, take, cards }) {
  if (TIERS[tier].busy) {
    const pipeline = tierPipeline(tier, spec, base, { after, take, cards });
    return pipeline ? aggregate(pipeline) : [];
  }
  // Donors with open requests are met on the way and left for the next tier
  const out = [];
  const chunk = Math.max(take * 2, 20);
  for (let from = after; ; ) {
    const pipeline = tierPipeline(tier, spec, base, { after: from, take: chunk, cards });
    if (!pipeline) return out;
    const read = await aggregate(pipeline);
    out.push(...read.filter((d) => !d.open.length));
    if (out.length >= take) return out.slice(0, take);
    if (read.length < chunk) return out;
    const last = read[read.length - 1];
    from = { name: last.fullName, id: last._id };
  }
}

const stageCount = (row, stage) => (row.open || []).find((x) => x._id === stage)?.n || 0;

/**
 * Reads one page. `aggregate(pipeline)` runs on the donors, `count(filter, limit)` counts
 * them. Returns { rows: [{ donor, pending, accepted, tier }], more, total }; `total` only
 * for the first page, null when it isn't known.
 */
async function readPage({ aggregate, count, cards }, spec, { after, take, exclude, hiddenUsers }) {
  const base = donorFilter(spec, { exclude, hiddenUsers });
  const counted = after
    ? Promise.resolve(null)
    : count({ ...base, ...(spec.province ? { $or: [{ province: exactAreaRegex(spec.province) }, ...(spec.city ? [{ district: exactAreaRegex(spec.city) }] : [])] } : {}) }, TOTAL_CAP + 1);
  const rows = [];
  for (let tier = after ? after.tier : 0; tier < TIERS.length && rows.length <= take; tier += 1) {
    const read = await readTier(aggregate, tier, spec, base, { after: after && after.tier === tier ? after : null, take: take + 1 - rows.length, cards });
    for (const d of read) rows.push({ donor: d, pending: stageCount(d, "pending"), accepted: stageCount(d, "accepted"), tier });
  }
  const total = await counted;
  return { rows: rows.slice(0, take), more: rows.length > take, total: total != null && total <= TOTAL_CAP ? total : null };
}

module.exports = { DEFAULT_COUNT, MAX_COUNT, TOTAL_CAP, TIERS, parseCount, encodeCursor, decodeCursor, donorFilter, tierPipeline, readTier, readPage };
