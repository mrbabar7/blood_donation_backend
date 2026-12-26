// Rules of the new Blood Bank stock that need no database.
const { BLOOD_GROUPS, COMPONENTS, SOURCES } = require("../../models/bloodBatchModel");
const v = require("../organizations/validation");
const { ApplicationError } = require("../organizations/applications");

const DAY = 24 * 3600 * 1000;
const PKT_MS = 5 * 3600 * 1000;
const MAX_UNITS = 200; // bags in one action, which is one transaction
const EXPIRING_DAYS = 3;

// Usual storage time from collection, in days. A suggestion that catches typing mistakes:
// staff can confirm a longer date, because the bag label decides.
const USUAL_SHELF_LIFE_DAYS = Object.freeze({ whole_blood: 35, red_cells: 42, platelets: 7, plasma: 365, cryo: 365 });

// Why staff take a bag out of stock. "entry_mistake" is for a bag that never existed.
const DISCARD_REASONS = Object.freeze(["damaged", "failed_screening", "temperature", "recalled", "missing", "entry_mistake", "other"]);

// The only changes a bag can go through.
const MOVES = Object.freeze({
  testing: ["free", "discarded", "expired", "transferred"],
  free: ["testing", "held", "discarded", "expired", "transferred"],
  held: ["free", "testing", "issued", "discarded", "expired"],
  issued: [],
  expired: [],
  discarded: [],
  transferred: [],
});

const invalid = (errors, message = "Some details need fixing.") => new ApplicationError(400, "INVALID", message, errors);
const text = (x, max) => (typeof x === "string" ? x.trim().slice(0, max) : "");

/**
 * When a bag stops being usable, in Pakistan time. With a time on the label: exactly then.
 * With only a date: from the start of that date, which is the careful reading and the rule
 * the current stock uses.
 */
function expiryMoment(expiresOn, expiresTime = "") {
  return new Date(Date.parse(`${expiresOn}T${expiresTime || "00:00"}:00.000Z`) - PKT_MS);
}

const isExpired = (unit, now) => new Date(unit.expiresAt).getTime() <= now;

/** What staff should see: a bag past its expiry is never shown as usable, even before the daily job. */
const shownState = (unit, now) => (["testing", "free"].includes(unit.state) && isExpired(unit, now) ? "expired" : unit.state);

const cleanBagNumber = (x) => String(x == null ? "" : x).trim().replace(/\s+/g, "").toUpperCase();

function validateBatch(body, now) {
  const errors = {};
  const today = v.pktToday(now);
  const bloodGroup = String(body.bloodGroup || "");
  const component = String(body.component || "");
  const units = Number(body.units);
  if (!BLOOD_GROUPS.includes(bloodGroup)) errors.bloodGroup = "Choose a blood group.";
  if (!COMPONENTS.includes(component)) errors.component = "Choose a component.";
  if (!Number.isInteger(units) || units < 1 || units > MAX_UNITS) errors.units = `Enter between 1 and ${MAX_UNITS} bags.`;

  const collectedOn = v.parseDay(body.collectedOn);
  const expiresOn = v.parseDay(body.expiresOn);
  const expiresTime = text(body.expiresTime, 5);
  if (!collectedOn) errors.collectedOn = "Enter the collection date.";
  else if (collectedOn > today) errors.collectedOn = "The collection date can't be in the future.";
  if (expiresTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(expiresTime)) errors.expiresTime = "Enter the time like 23:59.";
  if (!expiresOn) errors.expiresOn = "Enter the expiry date from the bag label.";
  else if (collectedOn && expiresOn < collectedOn) errors.expiresOn = "The expiry date must be after the collection date.";
  else if (!errors.expiresTime && expiryMoment(expiresOn, expiresTime).getTime() <= now) errors.expiresOn = "These bags have already expired.";

  let bagNumbers = [];
  if (body.bagNumbers !== undefined && body.bagNumbers !== null) {
    if (!Array.isArray(body.bagNumbers)) errors.bagNumbers = "Enter the bag numbers as a list.";
    else {
      bagNumbers = body.bagNumbers.map(cleanBagNumber);
      if (bagNumbers.every((n) => !n)) bagNumbers = [];
      if (bagNumbers.length && !errors.units && bagNumbers.length !== units) errors.bagNumbers = "Enter one number for each bag, or leave them all empty.";
      else if (bagNumbers.some((n) => n && !/^[A-Z0-9=&%./-]{1,40}$/.test(n))) errors.bagNumbers = "A bag number can have letters, digits and - / . = only.";
      else {
        const given = bagNumbers.filter(Boolean);
        const twice = given.find((n, i) => given.indexOf(n) !== i);
        if (twice) errors.bagNumbers = `${twice} is entered twice.`;
      }
    }
  }
  const source = body.source === undefined ? "donation" : body.source;
  if (!SOURCES.includes(source) || source === "transfer_in") errors.source = "Choose where the bags came from.";
  if (Object.keys(errors).length) throw invalid(errors);

  const usual = USUAL_SHELF_LIFE_DAYS[component];
  if (Date.parse(expiresOn) - Date.parse(collectedOn) > (usual + 1) * DAY && body.confirmDates !== true) {
    throw new ApplicationError(409, "CHECK_DATES", `That is longer than this component is usually stored (${usual} days). Check the bag label, then confirm.`, { expiresOn: "Longer than usual." });
  }
  return {
    bloodGroup, component, units, collectedOn, expiresOn, expiresTime,
    expiresAt: expiryMoment(expiresOn, expiresTime),
    bagNumbers, source,
    sourceName: text(body.sourceName, 120),
    reference: text(body.reference, 60),
    note: text(body.note, 300),
  };
}

module.exports = {
  DAY, MAX_UNITS, EXPIRING_DAYS, USUAL_SHELF_LIFE_DAYS, DISCARD_REASONS, MOVES,
  invalid, text, expiryMoment, isExpired, shownState, cleanBagNumber, validateBatch,
};
