// The provinces and cities of the app, with where each city is on the map, and the rules every
// saved address, donor profile and branch follows: a city on the list, of its own province.
//
// The list is the Region collection (admin dashboard); the standard list with its positions is
// bundled, for cities an admin has not placed and for a database without regions. The app turns
// a position into a city with the same data (src/location in the app).
const mongoose = require("mongoose");
const Region = require("../models/regionModel");
const standard = require("../config/cityCoordinates.json");
const { cached, invalidate } = require("../utils/ttlCache");
const { haversineKm, validCoord } = require("../utils/geo");

const KEY = "places:regions";
const TTL_MS = 60_000;
/** A new city is never this far from every other city of its province. */
const MAX_KM_FROM_PROVINCE = 200;

const PROVINCES = Object.keys(standard).filter((k) => !k.startsWith("_"));
const fold = (s) => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();

const regions = () =>
  cached(KEY, TTL_MS, async () => (mongoose.connection.readyState === 1 ? Region.find().select("province cities status").lean() : []));
const forget = () => invalidate(KEY);

/** city -> [latitude, longitude, 1 for a whole district] for a region: the admin's own positions first. */
function cityCoords(region) {
  const own = new Map((region.positions || []).map((p) => [p.city, p]));
  const known = standard[region.province] || {};
  const out = {};
  for (const city of region.cities || []) {
    const p = own.get(city);
    if (p && validCoord(p.latitude, p.longitude)) out[city] = [p.latitude, p.longitude];
    else if (known[city]) out[city] = known[city];
  }
  return out;
}

/**
 * The province and city as they are on the list, or which of the two is wrong. A city of the
 * standard list is accepted beside the admin's: an app that is offline offers that list.
 */
async function checkPlace(province, city) {
  const rows = await regions();
  const row = rows.find((r) => fold(r.province) === fold(province));
  const name = row ? row.province : PROVINCES.find((p) => fold(p) === fold(province));
  if (!name || (row && row.status !== "active")) return { ok: false, field: "province" };
  const found = [...(row ? row.cities : []), ...Object.keys(standard[name] || {})].find((c) => fold(c) === fold(city));
  return found ? { ok: true, province: name, city: found } : { ok: false, field: "city" };
}

/** Text a person can't find a place by: a Plus Code ("XW2P+XM"), coordinates, a bare number. */
function isUnreadableAddress(text) {
  const rest = String(text ?? "")
    .replace(/(^|[^\p{L}\p{N}])[23456789CFGHJMPQRVWX]{2,8}\+[23456789CFGHJMPQRVWX]{2,4}(?![\p{L}\p{N}])/giu, "$1 ")
    .replace(/-?\d{1,3}\.\d{3,}\s*°?\s*[NSEW]?/gi, " ");
  return !/\p{L}{2}|\d+\s*[-/]?\s*\p{L}/u.test(rest);
}

/** Admin positions for the cities of a region: { value } or { error }. */
function readPositions(list, { province, cities }) {
  if (!Array.isArray(list)) return { error: "Send the city positions as a list." };
  const known = Object.values(standard[province] || {});
  const value = new Map();
  for (const p of list) {
    const city = String((p && p.city) || "").trim();
    if (!cities.includes(city)) return { error: `${city || "This city"} isn't a city of ${province}.` };
    const { latitude, longitude } = p;
    if (typeof latitude !== "number" || typeof longitude !== "number" || !validCoord(latitude, longitude)) return { error: `Give ${city} a valid latitude and longitude.` };
    if (known.length && !known.some(([lat, lng]) => haversineKm(latitude, longitude, lat, lng) <= MAX_KM_FROM_PROVINCE)) {
      return { error: `That position isn't in ${province}. Check that latitude and longitude aren't swapped.` };
    }
    value.set(city, { city, latitude, longitude });
  }
  return { value: [...value.values()] };
}

module.exports = { checkPlace, cityCoords, isUnreadableAddress, readPositions, forget };
