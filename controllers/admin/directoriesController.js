const mongoose = require("mongoose");
const Hospital = require("../../models/hospitalModel");
const BloodBank = require("../../models/bankModel");
const Ambulance = require("../../models/ambulanceModel");
const { writeAuditLog } = require("./auditLogController");
const { createNotification } = require("../notificationController");
const { LEGACY_MESSAGE } = require("../../services/organizations/listing");

const MODELS = { hospitals: Hospital, bloodbanks: BloodBank, ambulances: Ambulance };
const LABELS = { hospitals: "hospital", bloodbanks: "blood bank", ambulances: "ambulance service" };
const isId = (v) => mongoose.isValidObjectId(v);
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Fields an admin may NOT overwrite through the generic edit endpoint.
const PROTECTED = new Set(["_id", "__v", "user", "createdAt", "updatedAt", "isSuspended", "suspendReason", "suspendedAt", "formType", "organizationId", "branchId"]);

// Blood banks (F2): a listing goes live only through the blood bank review. Legacy listings
// (no organizationId) can't be verified or restored here; verified ones are suspended and
// reinstated from Blood bank applications, so the listing and the organization never disagree.
const BANK_MANAGED = "This blood bank is managed from Blood bank applications. Suspend or reinstate it there.";

async function bloodBankBlock(req, id, action) {
  if (req.params.type !== "bloodbanks") return null;
  const doc = await BloodBank.findById(id).select("organizationId").lean();
  if (!doc) return null;
  if (doc.organizationId) return { code: "MANAGED_BY_ORGANIZATION", message: BANK_MANAGED };
  if (action === "verify") return { code: "LEGACY_BLOOD_BANK", message: LEGACY_MESSAGE };
  return null;
}

const refuse = (res, block) => res.status(409).json({ success: false, ...block });

// { a: { b: 1 } } -> { "a.b": 1 } so editing one nested field never wipes its siblings.
function flatten(obj, prefix = "", out = {}) {
  Object.keys(obj || {}).forEach((k) => {
    const v = obj[k];
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) flatten(v, key, out);
    else out[key] = v;
  });
  return out;
}

function modelFor(req, res) {
  const Model = MODELS[req.params.type];
  if (!Model) { res.status(400).json({ success: false, message: "Unknown directory type." }); return null; }
  return Model;
}

async function notifyOwner(doc, title, message) {
  const owner = doc.user || doc.userId;
  if (!owner) return;
  try { await createNotification({ userId: owner, title, message, link: "/my-directories", emailCopy: false }); } catch (_) { /* owner notice is best-effort */ }
}

// GET /admin/directories/:type?search=&status=all|verified|pending|suspended&city=&sort=&page=&limit=
exports.listAll = async (req, res) => {
  try {
    const Model = modelFor(req, res);
    if (!Model) return;
    const { search, status = "all", city, sort = "newest" } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

    const filter = {};
    if (search && String(search).trim()) {
      const rx = new RegExp(escapeRegex(String(search).trim()), "i");
      filter.$or = [{ name: rx }, { address: rx }, { phone: rx }, { email: rx }];
    }
    if (city && String(city).trim()) filter["addressDetails.city"] = new RegExp(`^${escapeRegex(String(city).trim())}$`, "i");
    if (status === "verified") { filter.isVerified = true; }
    else if (status === "pending") { filter.isVerified = false; filter.isSuspended = { $ne: true }; }
    else if (status === "suspended") { filter.isSuspended = true; }

    const sortMap = { newest: { createdAt: -1 }, oldest: { createdAt: 1 }, name: { name: 1 } };
    const [docs, total, verified, pending, suspended] = await Promise.all([
      Model.find(filter).sort(sortMap[sort] || sortMap.newest).skip((page - 1) * limit).limit(limit).lean(),
      Model.countDocuments(filter),
      Model.countDocuments({ isVerified: true }),
      Model.countDocuments({ isVerified: false, isSuspended: { $ne: true } }),
      Model.countDocuments({ isSuspended: true }),
    ]);
    res.status(200).json({
      success: true,
      data: docs,
      counts: { verified, pending, suspended, total: verified + pending + suspended },
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit) || 1, total },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/directories/:type/:id
exports.getEntry = async (req, res) => {
  try {
    const Model = modelFor(req, res);
    if (!Model) return;
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const doc = await Model.findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ success: false, message: "Not found." });
    res.status(200).json({ success: true, data: doc });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// PUT /admin/directories/:type/:id — edit any ordinary field (verify, rename, contact details…).
exports.updateEntry = async (req, res) => {
  try {
    const Model = modelFor(req, res);
    if (!Model) return;
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });

    const flat = flatten(req.body);
    const set = {};
    Object.keys(flat).forEach((k) => {
      const root = k.split(".")[0];
      if (PROTECTED.has(root)) return;
      if (!Model.schema.path(k) && !Model.schema.path(root)) return; // unknown fields are ignored
      set[k] = flat[k];
    });
    if (Object.keys(set).length === 0) return res.status(400).json({ success: false, message: "Nothing to update." });
    if ("isVerified" in set) {
      const block = await bloodBankBlock(req, req.params.id, "verify");
      if (block) return refuse(res, block);
    }

    const update = { $set: set };
    // Verifying a suspended listing also lifts the suspension.
    if (set.isVerified === true) { update.$set.isSuspended = false; update.$set.suspendReason = ""; update.$set.suspendedAt = null; }

    const before = await Model.findById(req.params.id).select("isVerified name user");
    const doc = await Model.findByIdAndUpdate(req.params.id, update, { new: true, runValidators: true });
    if (!doc) return res.status(404).json({ success: false, message: "Not found." });

    if (set.isVerified === true && before && !before.isVerified) {
      await notifyOwner(doc, "Your listing was approved", `${doc.name} is now visible in the directory.`);
    }
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Updated ${LABELS[req.params.type]} “${doc.name}” (${Object.keys(set).join(", ")})`, category: "directories" });
    res.status(200).json({ success: true, data: doc });
  } catch (error) {
    const status = error.name === "ValidationError" ? 400 : 500;
    res.status(status).json({ success: false, message: error.message });
  }
};

// POST /admin/directories/:type/:id/suspend { reason }
exports.suspendEntry = async (req, res) => {
  try {
    const Model = modelFor(req, res);
    if (!Model) return;
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const reason = String(req.body.reason || "").trim().slice(0, 300);
    if (!reason) return res.status(400).json({ success: false, message: "Add a reason — it's kept in the audit log." });
    const block = await bloodBankBlock(req, req.params.id, "suspend");
    if (block) return refuse(res, block);
    const doc = await Model.findByIdAndUpdate(req.params.id, { $set: { isSuspended: true, isVerified: false, suspendReason: reason, suspendedAt: new Date() } }, { new: true });
    if (!doc) return res.status(404).json({ success: false, message: "Not found." });
    await notifyOwner(doc, "Your listing was suspended", `${doc.name} is hidden from the directory. Reason: ${reason}. Contact support if you think this is a mistake.`);
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Suspended ${LABELS[req.params.type]} “${doc.name}”: ${reason}`, category: "directories" });
    res.status(200).json({ success: true, data: doc });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/directories/:type/:id/restore — lifts a suspension and re-publishes.
exports.restoreEntry = async (req, res) => {
  try {
    const Model = modelFor(req, res);
    if (!Model) return;
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const block = await bloodBankBlock(req, req.params.id, "verify");
    if (block) return refuse(res, block);
    const doc = await Model.findByIdAndUpdate(req.params.id, { $set: { isSuspended: false, isVerified: true, suspendReason: "", suspendedAt: null } }, { new: true });
    if (!doc) return res.status(404).json({ success: false, message: "Not found." });
    await notifyOwner(doc, "Your listing is live again", `${doc.name} is visible in the directory again.`);
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Restored ${LABELS[req.params.type]} “${doc.name}”`, category: "directories" });
    res.status(200).json({ success: true, data: doc });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteEntry = async (req, res) => {
  try {
    const Model = modelFor(req, res);
    if (!Model) return;
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const doc = await Model.findByIdAndDelete(req.params.id);
    if (!doc) return res.status(404).json({ success: false, message: "Not found." });
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Removed ${LABELS[req.params.type]} “${doc.name}”`, category: "directories" });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/directories/:type/bulk { ids: [], action: verify|suspend|restore|delete, reason? }
exports.bulk = async (req, res) => {
  try {
    const Model = modelFor(req, res);
    if (!Model) return;
    const { action, reason } = req.body;
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).filter(isId).slice(0, 200);
    if (ids.length === 0) return res.status(400).json({ success: false, message: "Select at least one listing." });
    let result;
    if (req.params.type === "bloodbanks" && ["verify", "restore", "suspend"].includes(action)) {
      return res.status(409).json({
        success: false,
        code: "BLOOD_BANK_REVIEW_REQUIRED",
        message: "Blood banks are verified, suspended and reinstated from Blood bank applications, one at a time.",
      });
    }
    if (action === "verify" || action === "restore") {
      result = await Model.updateMany({ _id: { $in: ids } }, { $set: { isVerified: true, isSuspended: false, suspendReason: "", suspendedAt: null } });
    } else if (action === "suspend") {
      const r = String(reason || "").trim().slice(0, 300);
      if (!r) return res.status(400).json({ success: false, message: "Add a reason." });
      result = await Model.updateMany({ _id: { $in: ids } }, { $set: { isSuspended: true, isVerified: false, suspendReason: r, suspendedAt: new Date() } });
    } else if (action === "delete") {
      result = await Model.deleteMany({ _id: { $in: ids } });
    } else {
      return res.status(400).json({ success: false, message: "Unknown action." });
    }
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Bulk ${action} on ${ids.length} ${LABELS[req.params.type]} listing(s)`, category: "directories" });
    res.status(200).json({ success: true, affected: result.modifiedCount ?? result.deletedCount ?? 0 });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
