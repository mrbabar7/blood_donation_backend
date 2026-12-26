const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const mongoose = require("mongoose");
const Admin = require("../../models/adminModel");
const AdminSession = require("../../models/adminSessionModel");
const AuditLog = require("../../models/auditLogModel");
const Role = require("../../models/roleModel");
const {
  PERMISSIONS, PERMISSION_CATALOG, ROLE_PERMISSIONS, SYSTEM_ROLE_LABELS,
  isSystemRole, permissionsOfRole, refreshCustomRoles, permissionsFor,
} = require("../../config/adminPermissions");
const { writeAuditLog } = require("./auditLogController");

const isId = (v) => mongoose.isValidObjectId(v);
const VALID_PERMS = Object.values(PERMISSIONS);

async function roleExists(key) {
  if (isSystemRole(key)) return true;
  return !!(await Role.exists({ key }));
}
async function activePlatformAdmins(excludeId) {
  return Admin.countDocuments({ role: "platform_admin", status: "active", ...(excludeId ? { _id: { $ne: excludeId } } : {}) });
}

// GET /admin/team — members + the role list the pickers need.
exports.listTeam = async (req, res) => {
  try {
    const [team, custom] = await Promise.all([Admin.find().select("-password").sort({ createdAt: 1 }).lean(), Role.find().sort({ name: 1 }).lean()]);
    const roles = [
      ...Object.keys(ROLE_PERMISSIONS).map((key) => ({ key, name: SYSTEM_ROLE_LABELS[key], description: "Built-in role", permissions: ROLE_PERMISSIONS[key], isSystem: true })),
      ...custom.map((r) => ({ _id: r._id, key: r.key, name: r.name, description: r.description, permissions: permissionsOfRole(r), isSystem: false })),
    ];
    const counts = {};
    team.forEach((m) => { counts[m.role] = (counts[m.role] || 0) + 1; });
    res.status(200).json({
      success: true,
      team: team.map((m) => ({ ...m, permissions: permissionsFor(m.role) })),
      roles: roles.map((r) => ({ ...r, memberCount: counts[r.key] || 0 })),
      catalog: PERMISSION_CATALOG,
      permissionMatrix: ROLE_PERMISSIONS, // kept for older clients
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/team/invite — creates an "invited" admin with a random temp password (returned once).
exports.inviteTeamMember = async (req, res) => {
  try {
    const { name, email, role } = req.body;
    if (!name || !email || !role) return res.status(400).json({ success: false, message: "Name, email and role are required." });
    if (!(await roleExists(role))) return res.status(400).json({ success: false, message: "That role doesn't exist." });
    const existing = await Admin.findOne({ email: String(email).toLowerCase().trim() });
    if (existing) return res.status(409).json({ success: false, message: "An admin with this email already exists." });

    const tempPassword = crypto.randomBytes(6).toString("hex");
    const hashed = await bcrypt.hash(tempPassword, 10);
    const admin = await Admin.create({ name: String(name).trim(), email: String(email).toLowerCase().trim(), password: hashed, role, status: "invited", invitedBy: req.admin._id });
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Invited ${admin.name} as ${role}`, category: "team" });
    res.status(201).json({
      success: true,
      admin: { id: admin._id, name: admin.name, email: admin.email, role: admin.role, status: admin.status },
      tempPassword,
      note: "Share this temporary password with them directly — it is shown only once.",
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// PATCH/PUT /admin/team/:id  { name?, role?, status? }  (status: active | disabled | invited)
exports.updateTeamMember = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const { role, status, name } = req.body;
    const target = await Admin.findById(id);
    if (!target) return res.status(404).json({ success: false, message: "Admin not found." });
    const self = String(target._id) === String(req.admin._id);
    const update = {};

    if (name) update.name = String(name).trim().slice(0, 80);
    if (role && role !== target.role) {
      if (!(await roleExists(role))) return res.status(400).json({ success: false, message: "That role doesn't exist." });
      if (self) return res.status(400).json({ success: false, message: "You can't change your own role." });
      if (target.role === "platform_admin" && target.status === "active" && (await activePlatformAdmins(target._id)) === 0) {
        return res.status(400).json({ success: false, message: "There must always be at least one active platform admin." });
      }
      update.role = role;
    }
    if (status && status !== target.status) {
      if (!["active", "disabled", "invited"].includes(status)) return res.status(400).json({ success: false, message: "Invalid status." });
      if (status === "disabled") {
        if (self) return res.status(400).json({ success: false, message: "You can't suspend your own account." });
        if (target.role === "platform_admin" && target.status === "active" && (await activePlatformAdmins(target._id)) === 0) {
          return res.status(400).json({ success: false, message: "There must always be at least one active platform admin." });
        }
      }
      update.status = status;
    }
    if (Object.keys(update).length === 0) return res.status(200).json({ success: true, admin: target });

    const admin = await Admin.findByIdAndUpdate(id, { $set: update }, { new: true }).select("-password");
    require("../../utils/adminAuthCache").clearAll(); // role/status/session change takes effect immediately
    if (update.status === "disabled" || update.role) await AdminSession.updateMany({ adminId: id, revoked: false }, { $set: { revoked: true } });
    require("../../utils/adminAuthCache").clearAll(); // role/status/session change takes effect immediately
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Updated team member ${admin.name}: ${JSON.stringify(update)}`, category: "team" });
    res.status(200).json({ success: true, admin });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// DELETE /admin/team/:id
exports.removeTeamMember = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid id." });
    if (String(id) === String(req.admin._id)) return res.status(400).json({ success: false, message: "You can't remove your own account." });
    const target = await Admin.findById(id);
    if (!target) return res.status(404).json({ success: false, message: "Admin not found." });
    if (target.role === "platform_admin" && target.status === "active" && (await activePlatformAdmins(target._id)) === 0) {
      return res.status(400).json({ success: false, message: "There must always be at least one active platform admin." });
    }
    await Admin.deleteOne({ _id: id });
    require("../../utils/adminAuthCache").clearAll(); // role/status/session change takes effect immediately
    await AdminSession.updateMany({ adminId: id }, { $set: { revoked: true } });
    require("../../utils/adminAuthCache").clearAll(); // role/status/session change takes effect immediately
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Removed team member ${target.name} (${target.email})`, category: "team" });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/team/:id/reset-password — new temporary password, shown once; all their sessions end.
exports.resetPassword = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const target = await Admin.findById(id);
    if (!target) return res.status(404).json({ success: false, message: "Admin not found." });
    const tempPassword = crypto.randomBytes(6).toString("hex");
    target.password = await bcrypt.hash(tempPassword, 10);
    await target.save();
    require("../../utils/adminAuthCache").clearAll(); // role/status/session change takes effect immediately
    await AdminSession.updateMany({ adminId: id, revoked: false }, { $set: { revoked: true } });
    require("../../utils/adminAuthCache").clearAll(); // role/status/session change takes effect immediately
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Reset the password of ${target.name}`, category: "team" });
    res.status(200).json({ success: true, tempPassword });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /admin/team/:id/force-logout
exports.forceLogout = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const target = await Admin.findById(id).select("name");
    if (!target) return res.status(404).json({ success: false, message: "Admin not found." });
    const r = await AdminSession.updateMany({ adminId: id, revoked: false }, { $set: { revoked: true } });
    require("../../utils/adminAuthCache").clearAll(); // role/status/session change takes effect immediately
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Ended all sessions of ${target.name}`, category: "team" });
    res.status(200).json({ success: true, ended: r.modifiedCount ?? r.nModified ?? 0 });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/team/:id/activity — recent actions + active sessions of one member.
exports.memberActivity = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const [logs, sessions] = await Promise.all([
      AuditLog.find({ actorId: id }).sort({ createdAt: -1 }).limit(30).lean(),
      AdminSession.find({ adminId: id, revoked: false }).sort({ lastActivityAt: -1 }).limit(10).select("ipAddress userAgent lastActivityAt createdAt").lean(),
    ]);
    res.status(200).json({ success: true, logs, sessions });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ---------------- custom roles ----------------
const cleanPerms = (arr) => [...new Set((Array.isArray(arr) ? arr : []).filter((p) => VALID_PERMS.includes(p)))];
const slug = (s) => String(s || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);

exports.createRole = async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    if (!name) return res.status(400).json({ success: false, message: "Give the role a name." });
    const key = slug(req.body.key || name);
    if (key.length < 3) return res.status(400).json({ success: false, message: "The role name is too short." });
    if (isSystemRole(key) || (await Role.exists({ key }))) return res.status(409).json({ success: false, message: "A role with that name already exists." });
    const role = await Role.create({ key, name: name.slice(0, 60), description: String(req.body.description || "").slice(0, 240), permissions: cleanPerms(req.body.permissions), organizationsSplit: true, createdBy: req.admin.name });
    await refreshCustomRoles();
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Created role “${role.name}”`, category: "team" });
    res.status(201).json({ success: true, role });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateRole = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const role = await Role.findById(id);
    if (!role) return res.status(404).json({ success: false, message: "Role not found." });
    if (req.body.name) role.name = String(req.body.name).trim().slice(0, 60);
    if (req.body.description !== undefined) role.description = String(req.body.description).slice(0, 240);
    if (req.body.permissions !== undefined) {
      role.permissions = cleanPerms(req.body.permissions);
      role.organizationsSplit = true;
    }
    await role.save();
    require("../../utils/adminAuthCache").clearAll(); // role/status/session change takes effect immediately
    await refreshCustomRoles();
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Updated role “${role.name}”`, category: "team" });
    res.status(200).json({ success: true, role });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteRole = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isId(id)) return res.status(400).json({ success: false, message: "Invalid id." });
    const role = await Role.findById(id);
    if (!role) return res.status(404).json({ success: false, message: "Role not found." });
    const inUse = await Admin.countDocuments({ role: role.key });
    if (inUse > 0) return res.status(400).json({ success: false, message: `${inUse} team member(s) still have this role. Move them to another role first.` });
    await Role.deleteOne({ _id: id });
    await refreshCustomRoles();
    await writeAuditLog({ actorId: req.admin._id, actorName: req.admin.name, action: `Deleted role “${role.name}”`, category: "team" });
    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
