// Shared list logic for the three public directory endpoints (blood banks, hospitals,
// ambulances). They use separate collections but identical list contracts, so
// the pagination/search/filter/distance behaviour lives here once and each controller
// only supplies its model + base visibility filter.
//
//  - No `limit` query param  -> legacy response (the whole verified list, 60s shared
//    cache). Kept so older callers (e.g. Manage Stock) keep working untouched.
//  - `limit` (1-30)          -> stable cursor pagination:
//        default order  : newest first (createdAt desc, _id desc), straight from MongoDB
//        sort=nearest   : (distanceKm asc, _id asc) — needs ?lat=&lng=; listings with no
//                         coordinates always sort last
//    Response adds { hasMore, nextCursor } and, on the first page only, `total` (the
//    number of listings matching the query).
//  - Optional filters (paginated mode): `search` (name/address, case-insensitive,
//    literal match), `bloodGroup=B-` (blood banks only: that group's stock not "none";
//    `minLevel=medium` asks for at least that level), `hasOPlus=1` (older form of
//    bloodGroup=O+).
//  - `toPublic` (optional) turns each stored listing into what the public may see.
//  - `extraAnd` (optional) adds filter clauses a directory builds from its own query
//    parameters (hospitals: service, department, free beds).
const mongoose = require("mongoose");
const { withDistance, haversineKm, validCoord } = require("./geo");
const { cached } = require("./ttlCache");

const DIRECTORY_CACHE_MS = 60_000;
const MAX_PAGE = 30;
const MAX_SEARCH = 80;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const unb64 = (s) => JSON.parse(Buffer.from(String(s), "base64url").toString("utf8"));

function decodeTimeCursor(raw) {
  try {
    const o = unb64(raw);
    if (!Number.isFinite(o.c) || !mongoose.isValidObjectId(o.i)) return null;
    return { c: new Date(o.c), i: new mongoose.Types.ObjectId(o.i) };
  } catch {
    return null;
  }
}

function decodeNearCursor(raw) {
  try {
    const o = unb64(raw);
    if (!mongoose.isValidObjectId(o.i)) return null;
    if (o.k !== null && !Number.isFinite(o.k)) return null;
    return { k: o.k === null ? Infinity : o.k, i: String(o.i) };
  } catch {
    return null;
  }
}

const BLOOD_GROUPS = ["O+", "O-", "A+", "A-", "B+", "B-", "AB+", "AB-"];
const LEVELS_FROM = { low: ["low", "medium", "high"], medium: ["medium", "high"], high: ["high"] };

async function listDirectory({ Model, key, baseFilter, req, res, supportsStock = false, toPublic = (x) => x, extraAnd = [] }) {
  const q = req.query || {};
  const send = (status, body) => res.status(status).json(body.data ? { ...body, data: body.data.map(toPublic) } : body);

  // ---- legacy (unpaginated) ----------------------------------------------------
  if (q.limit === undefined) {
    const all = await cached(`directory:${key}`, DIRECTORY_CACHE_MS, () => Model.find(baseFilter).sort({ createdAt: -1 }).lean());
    const items = withDistance(all, q);
    return send(200, { success: true, count: items.length, data: items });
  }

  // ---- paginated -----------------------------------------------------------------
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 10, 1), MAX_PAGE);
  const and = [];
  const search = typeof q.search === "string" ? q.search.trim().slice(0, MAX_SEARCH) : "";
  if (search) {
    const re = new RegExp(escapeRegex(search), "i");
    and.push({ $or: [{ name: re }, { address: re }] });
  }
  const hasOPlus = supportsStock && (q.hasOPlus === "1" || q.hasOPlus === "true");
  const group = supportsStock && BLOOD_GROUPS.includes(q.bloodGroup) ? q.bloodGroup : hasOPlus ? "O+" : null;
  if (group) {
    const levels = LEVELS_FROM[q.minLevel] || LEVELS_FROM.low;
    and.push({ stock: { $elemMatch: { bloodGroup: group, level: { $in: levels } } } });
  }
  and.push(...extraAnd);
  const queryFilter = and.length ? { ...baseFilter, $and: and } : { ...baseFilter };

  const lat = parseFloat(q.lat);
  const lng = parseFloat(q.lng);
  const geo = validCoord(lat, lng);
  const coordsOnly = geo ? { lat: q.lat, lng: q.lng } : {};
  const isFirst = !q.cursor;

  // ---- nearest-first ---------------------------------------------------------------
  if (geo && q.sort === "nearest") {
    let after = null;
    if (q.cursor) {
      after = decodeNearCursor(q.cursor);
      if (!after) return res.status(400).json({ success: false, message: "Invalid cursor." });
    }
    // Only coordinates are loaded for the ranking; full documents are fetched for the
    // one page being returned. Unfiltered rankings are shared via the 60s cache.
    const loadLight = () => Model.find(queryFilter, { location: 1, currentLocation: 1 }).lean();
    const light = and.length ? await loadLight() : await cached(`directory:${key}:geo`, DIRECTORY_CACHE_MS, loadLight);
    const ranked = light
      .map((it) => {
        const loc = [it.location, it.currentLocation].find((l) => l && validCoord(l.latitude, l.longitude));
        const km = loc ? Math.round(haversineKm(lat, lng, loc.latitude, loc.longitude) * 10) / 10 : Infinity;
        return { id: String(it._id), k: km };
      })
      .sort((a, b) => a.k - b.k || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const rest = after ? ranked.filter((r) => r.k > after.k || (r.k === after.k && r.id > after.i)) : ranked;
    const slice = rest.slice(0, limit + 1);
    const hasMore = slice.length > limit;
    const pageRanks = hasMore ? slice.slice(0, limit) : slice;
    const docs = await Model.find({ _id: { $in: pageRanks.map((r) => r.id) } }).lean();
    const byId = new Map(docs.map((d) => [String(d._id), d]));
    const ordered = pageRanks.map((r) => byId.get(r.id)).filter(Boolean);
    const last = pageRanks[pageRanks.length - 1];
    return send(200, {
      success: true,
      data: withDistance(ordered, coordsOnly),
      hasMore,
      nextCursor: hasMore && last ? b64({ k: Number.isFinite(last.k) ? last.k : null, i: last.id }) : null,
      ...(isFirst ? { total: ranked.length } : {}),
    });
  }

  // ---- default: newest first, DB-level cursor ------------------------------------------
  const pageFilter = { ...queryFilter };
  if (q.cursor) {
    const cur = decodeTimeCursor(q.cursor);
    if (!cur) return res.status(400).json({ success: false, message: "Invalid cursor." });
    pageFilter.$and = [...and, { $or: [{ createdAt: { $lt: cur.c } }, { createdAt: cur.c, _id: { $lt: cur.i } }] }];
  }
  const [rows, total] = await Promise.all([
    Model.find(pageFilter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean(),
    isFirst ? Model.countDocuments(queryFilter) : Promise.resolve(null),
  ]);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return send(200, {
    success: true,
    data: withDistance(page, coordsOnly),
    hasMore,
    nextCursor: hasMore && last ? b64({ c: new Date(last.createdAt).getTime(), i: String(last._id) }) : null,
    ...(isFirst ? { total } : {}),
  });
}

module.exports = { listDirectory, DIRECTORY_CACHE_MS };
