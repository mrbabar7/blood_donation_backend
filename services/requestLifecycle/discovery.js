// Discovery cards with the new Request Lifecycle on (UI/UX D, board 03/09; D-3, D-21).
// Adds `lifecycle` to each donor of a seeker's donor list, so the card can show the
// right state button without another request:
//   openCardId           an active new-engine card with this donor exists: "Open request"
//   rejectionBlockUntil  24h after this donor rejected the seeker: Send request disabled
//   pending, accepted    the donor's open cards by stage ("n pending · n accepted")
//   open, seekability    open requests of either engine and the Seekability % (null
//                        when hidden: committed, resting, restricted, unavailable)
// While the REQUEST_LIFECYCLE_V2 switch is off nothing is added and nothing is queried.
const mongoose = require("mongoose");
const { DonationRequest } = require("../../models/formModel");
const { isLifecycleV2Enabled } = require("./flag");
const { FINAL, STAGE } = require("./statuses");
const { T } = require("./timers");
const seekability = require("./seekability");

const oid = (v) => (v instanceof mongoose.Types.ObjectId ? v : new mongoose.Types.ObjectId(String(v)));

/** Pure: builds each donor's `lifecycle` from the three query results. */
function lifecycleFor(donorIds, { open = [], rejected = [], counts = [], legacy = [] }, donors = [], now = new Date()) {
  const out = new Map(donorIds.map((id) => [String(id), { openCardId: null, rejectionBlockUntil: null, pending: 0, accepted: 0, open: 0, seekability: null }]));
  for (const c of open) {
    const x = out.get(String(c.donorId));
    if (x) x.openCardId = String(c._id);
  }
  for (const r of rejected) {
    const x = out.get(String(r.donorId));
    const until = new Date(new Date(r.lc.final.at).getTime() + T.REJECTION_BLOCK).toISOString();
    if (x && (!x.rejectionBlockUntil || until > x.rejectionBlockUntil)) x.rejectionBlockUntil = until;
  }
  for (const g of counts) {
    const x = out.get(String(g._id.donorId));
    if (!x) continue;
    if (g._id.stage === STAGE.PENDING) x.pending = g.n;
    if (g._id.stage === STAGE.ACCEPTED) x.accepted = g.n;
  }
  const legacyOpen = new Map(legacy.map((g) => [String(g._id), g.n]));
  const byId = new Map(donors.map((d) => [String(d._id), d]));
  for (const [id, x] of out) {
    x.open = x.pending + x.accepted + (legacyOpen.get(id) || 0);
    x.seekability = byId.has(id) ? seekability.seekabilityOf(byId.get(id), x.open, now).percent : null;
  }
  return out;
}

async function attachLifecycleState(seekerUserId, donors, { now = new Date(), enabled = isLifecycleV2Enabled } = {}) {
  if (!seekerUserId || !Array.isArray(donors) || !donors.length) return donors;
  try {
    if (!(await enabled())) return donors;
    const ids = donors.map((d) => d._id).filter((id) => mongoose.Types.ObjectId.isValid(String(id))).map(oid);
    const seekerId = oid(seekerUserId);
    const [open, rejected, counts, legacy] = await Promise.all([
      DonationRequest.find({ engine: "v2", seekerId, donorId: { $in: ids }, "lc.final.status": null }).select("_id donorId").lean(),
      DonationRequest.find({
        engine: "v2",
        seekerId,
        donorId: { $in: ids },
        "lc.final.status": FINAL.REJECTED,
        "lc.final.at": { $gt: new Date(now.getTime() - T.REJECTION_BLOCK) },
      })
        .select("donorId lc.final.at")
        .lean(),
      DonationRequest.aggregate([
        { $match: { engine: "v2", donorId: { $in: ids }, "lc.final.status": null, "lc.stage": { $in: [STAGE.PENDING, STAGE.ACCEPTED] } } },
        { $group: { _id: { donorId: "$donorId", stage: "$lc.stage" }, n: { $sum: 1 } } },
      ]),
      DonationRequest.aggregate([
        { $match: { engine: { $ne: "v2" }, donorId: { $in: ids }, status: { $in: seekability.LEGACY_OPEN } } },
        { $group: { _id: "$donorId", n: { $sum: 1 } } },
      ]),
    ]);
    const map = lifecycleFor(ids, { open, rejected, counts, legacy }, donors, now);
    for (const d of donors) d.lifecycle = map.get(String(d._id)) || null;
  } catch (err) {
    // Discovery never fails because of this; the card falls back to Send request
    console.error("[lifecycle v2] discovery state:", err && err.message);
  }
  return donors;
}

module.exports = { attachLifecycleState, lifecycleFor };
