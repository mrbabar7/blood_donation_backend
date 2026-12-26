// Time limits of the new Blood Bank. None is a fixed rule:
//   1. the platform sets a default and a range,
//   2. a bank may choose its own value in that range, and a branch its own again,
//   3. a request keeps the limits it was sent with.
// The starting values are for testing. Blood banks and a transfusion doctor still have to
// confirm them before launch.
const mongoose = require("mongoose");
const Settings = require("../../models/bloodBankSettingsModel");
const Branch = require("../../models/organizationBranchModel");
const members = require("../organizations/members");
const activity = require("../organizations/activity");
const { ready } = require("./switch");
const { ApplicationError } = require("../organizations/applications");

const HOURS = 60;
const LIMITS = Object.freeze({
  urgentAlertMinutes: { value: 30, min: 5, max: 4 * HOURS, label: "Alert staff again about an urgent request" },
  urgentCloseMinutes: { value: 2 * HOURS, min: 30, max: 24 * HOURS, label: "Close an urgent request nobody answered" },
  plannedCloseMinutes: { value: 24 * HOURS, min: HOURS, max: 72 * HOURS, label: "Close a planned request nobody answered" },
  holdMinutes: { value: 6 * HOURS, min: 30, max: 24 * HOURS, label: "Usual hold" },
  maxHoldMinutes: { value: 24 * HOURS, min: HOURS, max: 72 * HOURS, label: "Longest hold" },
  graceMinutes: { value: 30, min: 0, max: 4 * HOURS, label: "Extra time after the deadline" },
  reminderMinutes: { value: HOURS, min: 10, max: 12 * HOURS, label: "Remind the person before the deadline" },
  // The end of this time erases the details, so it is the platform's decision.
  contactDays: { value: 30, min: 1, max: 365, label: "Days a person's contact details are kept after a request closed", platformOnly: true },
  // A lawyer still has to confirm how long these may or must be kept.
  identityDays: { value: 30, min: 1, max: 365, label: "Days pictures of identity cards are kept after a decision", platformOnly: true },
  openPerPerson: { value: 5, min: 1, max: 20, label: "Open requests per person", platformOnly: true },
});
const KEYS = Object.keys(LIMITS);
const OUTER = { min: 0, max: 7 * 24 * HOURS }; // the platform's own range can't go past a week

const orgKey = (id) => `organization:${id}`;
const branchKey = (id) => `branch:${id}`;
const clamp = (n, { min, max }) => Math.min(max, Math.max(min, n));

function platformOf(doc) {
  const out = {};
  for (const k of KEYS) {
    const range = { min: LIMITS[k].min, max: LIMITS[k].max, ...((doc && doc.ranges && doc.ranges[k]) || {}) };
    out[k] = { ...range, value: clamp((doc && doc.values && doc.values[k]) ?? LIMITS[k].value, range) };
  }
  return out;
}

/** Two limits that only make sense together. */
function fitTogether(v) {
  return { ...v, holdMinutes: Math.min(v.holdMinutes, v.maxHoldMinutes), urgentAlertMinutes: Math.min(v.urgentAlertMinutes, v.urgentCloseMinutes) };
}

async function load(organizationId, branchId) {
  const rows = await Settings.find({ _id: { $in: ["platform", orgKey(organizationId), branchKey(branchId)] } }).lean();
  const of = (id) => rows.find((r) => r._id === id) || null;
  return { platform: platformOf(of("platform")), org: of(orgKey(organizationId)), branch: of(branchKey(branchId)) };
}

const pick = ({ platform, org, branch }, k) => {
  const own = LIMITS[k].platformOnly ? undefined : ((branch && branch.values && branch.values[k]) ?? (org && org.values && org.values[k]));
  // A range that was narrowed later still applies to what a bank chose before.
  return clamp(own ?? platform[k].value, platform[k]);
};

/** The limits in force at a branch now. */
async function forBranch(organizationId, branchId) {
  const all = await load(organizationId, branchId);
  return fitTogether(Object.fromEntries(KEYS.map((k) => [k, pick(all, k)])));
}

/** The platform's own values. */
async function forPlatform() {
  const now = platformOf(await Settings.findById("platform").lean());
  return Object.fromEntries(KEYS.map((k) => [k, now[k].value]));
}

// ---- a bank's own values ------------------------------------------------------------------

async function access(user, orgId, branchId, permission) {
  await ready();
  if (branchId && !mongoose.isValidObjectId(branchId)) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  const ctx = await members.requireOrgPermission(user._id, orgId, permission, { branchId: branchId || null });
  if (ctx.org.type !== "bloodbank") throw new ApplicationError(404, "NOT_FOUND", "This isn't part of this organization.");
  if (branchId && !(await Branch.exists({ _id: branchId, organizationId: ctx.org._id }))) throw new ApplicationError(404, "NOT_FOUND", "Branch not found.");
  return ctx;
}

async function get(user, orgId, { branchId = null } = {}) {
  const { org, membership } = await access(user, orgId, branchId, "org.view");
  const all = await load(org._id, branchId);
  const now = fitTogether(Object.fromEntries(KEYS.map((k) => [k, pick(all, k)])));
  const own = branchId ? all.branch : all.org;
  return {
    branchId: branchId || null,
    canEdit: members.can(membership, "org.edit", { branchId }) && org.status === "verified" && (!!branchId || !(membership.branchIds || []).length),
    settings: KEYS.filter((k) => !LIMITS[k].platformOnly).map((k) => ({
      key: k, label: LIMITS[k].label, value: now[k], own: (own && own.values && own.values[k]) ?? null, min: all.platform[k].min, max: all.platform[k].max,
    })),
  };
}

const whole = (n) => Number.isInteger(n);

/** Saves a bank's or branch's own values. `null` goes back to the value above it. */
async function update(user, orgId, body = {}, { branchId = null } = {}) {
  const { org, membership } = await access(user, orgId, branchId, "org.edit");
  if (!branchId && (membership.branchIds || []).length) throw new ApplicationError(403, "NOT_ALLOWED", "You can change the times of your own branches only.");
  const given = body.values && typeof body.values === "object" ? body.values : {};
  const all = await load(org._id, branchId);
  const errors = {};
  const set = {};
  const unset = {};
  for (const [k, n] of Object.entries(given)) {
    if (!LIMITS[k] || LIMITS[k].platformOnly) errors[k] = "This can't be changed here.";
    else if (n === null) unset[`values.${k}`] = 1;
    else if (!whole(n) || n < all.platform[k].min || n > all.platform[k].max) errors[k] = `Choose between ${all.platform[k].min} and ${all.platform[k].max} minutes.`;
    else set[`values.${k}`] = n;
  }
  const id = branchId ? branchKey(branchId) : orgKey(org._id);
  const mine = { ...((branchId ? all.branch : all.org) || {}) };
  mine.values = Object.fromEntries(Object.entries({ ...mine.values, ...given }).filter(([, n]) => n !== null));
  const next = Object.fromEntries(KEYS.map((k) => [k, pick({ ...all, [branchId ? "branch" : "org"]: mine }, k)]));
  if (!Object.keys(errors).length) {
    if (next.holdMinutes > next.maxHoldMinutes) errors.holdMinutes = "The usual hold can't be longer than the longest hold.";
    if (next.urgentAlertMinutes >= next.urgentCloseMinutes) errors.urgentAlertMinutes = "This must come before the request closes.";
  }
  if (Object.keys(errors).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", errors);
  if (Object.keys(set).length || Object.keys(unset).length) {
    await Settings.updateOne(
      { _id: id },
      { $set: { organizationId: org._id, branchId: branchId || null, updatedBy: user._id, ...set }, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
      { upsert: true },
    );
    await activity.record({ organizationId: org._id, branchId: branchId || null, type: "blood_times_changed", actor: user, data: { changed: Object.keys(given) } });
  }
  return get(user, orgId, { branchId });
}

// ---- the platform's defaults and ranges (Admin) -------------------------------------------

async function platform() {
  await ready();
  const now = platformOf(await Settings.findById("platform").lean());
  return { settings: KEYS.map((k) => ({ key: k, label: LIMITS[k].label, platformOnly: !!LIMITS[k].platformOnly, ...now[k] })) };
}

/** `body.settings` is { key: { value?, min?, max? } }. */
async function updatePlatform(admin, body = {}) {
  await ready();
  const now = platformOf(await Settings.findById("platform").lean());
  const given = body.settings && typeof body.settings === "object" ? body.settings : {};
  const errors = {};
  const set = {};
  for (const [k, change] of Object.entries(given)) {
    if (!LIMITS[k] || !change || typeof change !== "object") {
      errors[k] = "Unknown setting.";
      continue;
    }
    const next = { ...now[k], ...Object.fromEntries(["value", "min", "max"].filter((f) => change[f] !== undefined).map((f) => [f, change[f]])) };
    const floor = k === "graceMinutes" ? 0 : 1;
    if (![next.value, next.min, next.max].every(whole) || next.min < Math.max(floor, OUTER.min) || next.max > OUTER.max || next.min > next.max) errors[k] = "Enter whole numbers, no more than 7 days for times.";
    else if (next.value < next.min || next.value > next.max) errors[k] = "The default must be inside the range.";
    else {
      now[k] = next;
      set[`values.${k}`] = next.value;
      set[`ranges.${k}`] = { min: next.min, max: next.max };
    }
  }
  if (!Object.keys(errors).length) {
    if (now.holdMinutes.value > now.maxHoldMinutes.value) errors.holdMinutes = "The usual hold can't be longer than the longest hold.";
    if (now.urgentAlertMinutes.value >= now.urgentCloseMinutes.value) errors.urgentAlertMinutes = "This must come before the request closes.";
  }
  if (Object.keys(errors).length) throw new ApplicationError(400, "INVALID", "Some details need fixing.", errors);
  if (Object.keys(set).length) {
    await Settings.updateOne({ _id: "platform" }, { $set: { ...set, updatedBy: admin._id } }, { upsert: true });
    await audit({ actorId: admin._id, actorName: admin.name, action: `Changed blood bank time limits (${Object.keys(given).join(", ")})`, category: "platform" });
  }
  return platform();
}

let audit = (entry) => require("../../controllers/admin/auditLogController").writeAuditLog(entry);
/** Tests capture audit entries here. */
function setAuditWriter(fn) {
  audit = fn;
}

module.exports = { LIMITS, forBranch, forPlatform, get, update, platform, updatePlatform, setAuditWriter };
