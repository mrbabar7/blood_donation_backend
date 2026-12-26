// What a branch offers: created with the approval, then kept up to date by its owner or
// manager. The licence kind and the responsible doctor were reviewed, so they change only
// with an approved licence renewal.
const Profile = require("../../models/bloodBankProfileModel");
const Branch = require("../../models/organizationBranchModel");
const mongoose = require("mongoose");
const members = require("../organizations/members");
const activity = require("../organizations/activity");
const { ApplicationError } = require("../organizations/applications");
const { validateServices, missingServices, publicOptions } = require("./registration");
const { invalid } = require("./rules");

const FIELDS = ["components", "facilities", "hospitalBased", "parentHospital", "email", "website", "secondPhone"];
const pick = (from) => Object.fromEntries(FIELDS.filter((k) => from && from[k] !== undefined).map((k) => [k, from[k]]));
const doctorOf = (d) => ({ fullName: (d && d.fullName) || "", pmdcNumber: (d && d.pmdcNumber) || "" });

/** Saves the profile of a branch that is being approved, in the same transaction. */
async function createFor(session, branch, { services, doctor, licenceKind }) {
  await Profile.updateOne(
    { _id: branch._id },
    { $set: { organizationId: branch.organizationId, ...pick(services), licenceKind: licenceKind || "", doctor: doctorOf(doctor) } },
    { upsert: true, session, setDefaultsOnInsert: true },
  );
}

/** A renewal was approved. Only what it gave replaces the earlier facts. */
async function licenceRenewed(session, branch, { kind, doctor }) {
  const set = { ...(kind ? { licenceKind: kind } : {}), ...(doctor && doctor.fullName ? { doctor: doctorOf(doctor) } : {}) };
  if (Object.keys(set).length) await Profile.updateOne({ _id: branch._id }, { $set: { organizationId: branch.organizationId, ...set } }, { upsert: true, session, setDefaultsOnInsert: true });
}

async function access(user, orgId, branchId, permission) {
  if (!mongoose.isValidObjectId(branchId)) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  const ctx = await members.requireOrgPermission(user._id, orgId, permission, { branchId });
  const branch = ctx.org.type === "bloodbank" ? await Branch.findOne({ _id: branchId, organizationId: ctx.org._id, status: { $in: ["active", "closed"] } }).lean() : null;
  if (!branch) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  return { ...ctx, branch };
}

const view = (p, branch, canEdit) => ({
  branchId: String(branch._id),
  ...pick({ components: [], facilities: [], hospitalBased: null, parentHospital: "", email: "", website: "", secondPhone: "", ...(p || {}) }),
  licenceKind: (p && p.licenceKind) || "",
  doctor: doctorOf(p && p.doctor),
  updatedAt: (p && p.updatedAt) || null,
  canEdit,
});

async function get(user, orgId, branchId) {
  const { membership, org, branch } = await access(user, orgId, branchId, "org.view");
  const canEdit = members.can(membership, "branch.manage", { branchId }) && org.status === "verified" && branch.status === "active";
  return { profile: view(await Profile.findById(branch._id).lean(), branch, canEdit), options: publicOptions() };
}

async function update(user, orgId, branchId, body = {}) {
  const { org, branch } = await access(user, orgId, branchId, "branch.manage");
  if (branch.status !== "active") throw new ApplicationError(409, "NOT_ACTIVE", "Only an active branch can be changed.");
  const given = pick(body);
  const r = validateServices(given);
  if (!r.ok) throw invalid(r.errors);
  const current = await Profile.findById(branch._id).lean();
  const missing = missingServices({ ...(current || {}), ...r.value });
  if (missing.length) throw invalid(Object.fromEntries(missing.map((m) => [m.field, `${m.message} can't be empty.`])));
  // Only if nobody changed it since it was read.
  const seen = body.updatedAt ? new Date(body.updatedAt) : current && current.updatedAt;
  let saved = null;
  try {
    if (!seen || !Number.isNaN(seen.getTime())) saved = await Profile.findOneAndUpdate(
      { _id: branch._id, ...(current ? { updatedAt: seen } : {}) },
      { $set: { organizationId: org._id, ...r.value } },
      { new: true, upsert: !current, setDefaultsOnInsert: true },
    ).lean();
  } catch (err) {
    if (!err || err.code !== 11000) throw err;
  }
  if (!saved) throw new ApplicationError(409, "STALE", "This branch changed since you opened it. Reload it.");
  await activity.record({ organizationId: org._id, branchId: branch._id, type: "branch_updated", actor: user, data: { fields: Object.keys(r.value) } });
  return { profile: view(saved, branch, true) };
}

module.exports = { createFor, licenceRenewed, get, update };
