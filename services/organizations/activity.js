// The organization activity feed (F3). Recording never fails the action that caused it:
// a lost feed entry is better than a failed answer to a request.
const mongoose = require("mongoose");
const Activity = require("../../models/organizationActivityModel");

const MAX_PAGE = 50;

function actorOf(who, type = "user") {
  if (!who) return { actorType: "system", actorId: null, actorName: "" };
  return { actorType: type, actorId: who._id || who.id || null, actorName: String(who.name || "").slice(0, 120) };
}

/**
 * Records one entry. `actor` is a user or admin document (or null for the system);
 * `actorType` says which.
 */
async function record({ organizationId, branchId = null, type, actor = null, actorType = "user", data = {} }) {
  if (!organizationId || !type) return null;
  try {
    return await Activity.create({ organizationId, branchId, type, data, ...actorOf(actor, actor ? actorType : "system") });
  } catch (err) {
    console.error("Organization activity not recorded:", err.message);
    return null;
  }
}

function view(a) {
  return {
    id: String(a._id),
    organizationId: String(a.organizationId),
    type: a.type,
    branchId: a.branchId ? String(a.branchId) : null,
    actorType: a.actorType,
    actorName: a.actorType === "admin" ? "" : a.actorName, // reviewers stay anonymous to organizations
    data: a.data || {},
    at: a.createdAt,
  };
}

/**
 * Newest first. `branchIds` limits it to those branches plus organization-wide entries.
 * `before` is the id of the last entry already shown.
 */
async function list(organizationId, { branchIds = null, before = null, limit = 20 } = {}) {
  const filter = { organizationId };
  if (branchIds && branchIds.length) filter.$or = [{ branchId: null }, { branchId: { $in: branchIds } }];
  if (before && mongoose.isValidObjectId(before)) {
    const last = await Activity.findById(before).select("createdAt").lean();
    if (last) {
      filter.$and = [{ $or: [{ createdAt: { $lt: last.createdAt } }, { createdAt: last.createdAt, _id: { $lt: last._id } }] }];
    }
  }
  const n = Math.min(MAX_PAGE, Math.max(1, Number(limit) || 20));
  const rows = await Activity.find(filter).sort({ createdAt: -1, _id: -1 }).limit(n + 1).lean();
  return { items: rows.slice(0, n).map(view), hasMore: rows.length > n };
}

module.exports = { record, list, view };
