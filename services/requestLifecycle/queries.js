// Shared ways to read a card's status and to count completed donations, for the screens
// and Admin pages outside this folder.
const { ENGINE_V2, FINAL, fixture } = require("./statuses");

const NAMES = Object.fromEntries([...fixture.stages, ...fixture.finals].map((x) => [x.key, x.name]));
const COMPLETED_FINALS = [FINAL.COMPLETED_SEEKER_CONFIRMED, FINAL.COMPLETED_ADMIN_VERIFIED];

/** Every request query starts from this. */
const CARDS = Object.freeze({ engine: ENGINE_V2 });

/** The key a card is shown with: its final status, else its stage. */
const statusKeyOf = (card) => {
  const lc = (card && card.lc) || {};
  return (lc.final && lc.final.status) || lc.stage || null;
};
const statusNameOf = (card) => NAMES[statusKeyOf(card)] || null;

/** Completed donations. */
const COMPLETED_CARDS = Object.freeze({ ...CARDS, "lc.final.status": { $in: COMPLETED_FINALS } });
/** Aggregation expression: one status value per card, for grouping. */
const STATUS_KEY = { $ifNull: ["$lc.final.status", "$lc.stage"] };

module.exports = { CARDS, COMPLETED_CARDS, COMPLETED_FINALS, STATUS_KEY, statusKeyOf, statusNameOf };
