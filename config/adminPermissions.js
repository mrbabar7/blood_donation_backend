// Single source of truth for the role-permission matrix shown on the Team & Roles
// screen — and, critically, enforced here server-side. The UI hiding a button is a
// convenience; this file is the actual security boundary.
//
// Roles come from two places:
//   1. SYSTEM roles below (fixed, can't be edited or deleted), and
//   2. CUSTOM roles created in the dashboard (models/roleModel.js), held in an
//      in-memory cache so permission checks stay synchronous and fast.
const PERMISSIONS = {
  VIEW_DONORS_REQUESTS: "view_donors_requests",
  MANAGE_DONORS: "manage_donors", // suspend/flag/edit/ban users
  APPROVE_VERIFICATION: "approve_verification", // review applications and requests, open their documents
  SUSPEND_ORGANIZATIONS: "suspend_organizations", // suspend, reinstate, pause a branch
  MONITOR_ORGANIZATIONS: "monitor_organizations", // read-only, no documents, no contact details of staff
  SEND_BROADCASTS: "send_broadcasts",
  MANAGE_TEAM: "manage_team",
  EDIT_SETTINGS: "edit_settings",
  MANAGE_CONTENT: "manage_content",
  MANAGE_REGIONS: "manage_regions",
  SUPPORT_INBOX: "support_inbox",
  MANAGE_SECURITY: "manage_security",
  MONITOR_CHATS: "monitor_chats", // read user conversations + moderation
  SUPPORT_CALLS: "support_calls", // answer in-app support calls
  HANDLE_CASES: "handle_cases", // Needs Attention cases: contact, evidence, outcome, appeals (FD 13)
  SUPERVISE_CASES: "supervise_cases", // case supervisors: reassign, all evidence, legal hold
};

// Human-readable catalogue — powers the permission checkboxes in the role editor.
const PERMISSION_CATALOG = [
  { key: PERMISSIONS.VIEW_DONORS_REQUESTS, label: "View users, donors & requests", group: "People", description: "Read-only access to user lists, donor profiles, blood requests, analytics and logs." },
  { key: PERMISSIONS.MANAGE_DONORS, label: "Manage users & donors", group: "People", description: "Ban/unban users, suspend or flag donors, force sign-outs, edit account notes." },
  { key: PERMISSIONS.APPROVE_VERIFICATION, label: "Review organizations", group: "Directories", description: "Review applications, licence renewals, new branches and ownership transfers, including their private documents." },
  { key: PERMISSIONS.SUSPEND_ORGANIZATIONS, label: "Suspend organizations", group: "Directories", description: "Suspend and reinstate verified organizations, and pause a branch. Give it together with Monitor organizations, so they can be found." },
  { key: PERMISSIONS.MONITOR_ORGANIZATIONS, label: "Monitor organizations", group: "Directories", description: "Read-only view of verified organizations, their branches, activity and reports. No documents, and no phone numbers or emails of staff." },
  { key: PERMISSIONS.MANAGE_REGIONS, label: "Manage regions", group: "Directories", description: "Edit provinces, districts and cities." },
  { key: PERMISSIONS.SUPPORT_INBOX, label: "Live chat support", group: "Support", description: "Answer user support chats, saved replies, assignments." },
  { key: PERMISSIONS.SUPPORT_CALLS, label: "Support calls", group: "Support", description: "Receive and handle in-app support calls from users." },
  { key: PERMISSIONS.MONITOR_CHATS, label: "Monitor user chats", group: "Safety", description: "Read conversations between users, review flagged messages, warn or mute users. Every view is logged." },
  { key: PERMISSIONS.HANDLE_CASES, label: "Handle request cases", group: "Safety", description: "Work Needs Attention cases: contact parties, review evidence, record outcomes, decide appeals made against another Admin's outcome, lift restrictions. Every evidence view is logged." },
  { key: PERMISSIONS.SUPERVISE_CASES, label: "Supervise request cases", group: "Safety", description: "Reassign cases, open any case's evidence, set legal holds on evidence." },
  { key: PERMISSIONS.SEND_BROADCASTS, label: "Send broadcasts", group: "Reach", description: "Send push notifications to groups of users." },
  { key: PERMISSIONS.MANAGE_CONTENT, label: "Manage content", group: "Reach", description: "Pages, popups, heroes, reviews and SEO." },
  { key: PERMISSIONS.EDIT_SETTINGS, label: "Edit app settings", group: "Platform", description: "Maintenance mode, version gate, platform settings." },
  { key: PERMISSIONS.MANAGE_SECURITY, label: "Security & compliance", group: "Platform", description: "Security center, IP allowlist, privacy requests, backups, fraud tools." },
  { key: PERMISSIONS.MANAGE_TEAM, label: "Manage team & roles", group: "Platform", description: "Invite staff, change roles, suspend or remove team members." },
];

const ROLE_PERMISSIONS = {
  platform_admin: Object.values(PERMISSIONS), // full access
  engineering_admin: [
    PERMISSIONS.VIEW_DONORS_REQUESTS,
    PERMISSIONS.EDIT_SETTINGS,
    PERMISSIONS.MANAGE_REGIONS,
    PERMISSIONS.MANAGE_SECURITY,
  ],
  medical_reviewer: [
    PERMISSIONS.VIEW_DONORS_REQUESTS,
    PERMISSIONS.APPROVE_VERIFICATION,
    PERMISSIONS.SUSPEND_ORGANIZATIONS,
    PERMISSIONS.MONITOR_ORGANIZATIONS,
  ],
  support_agent: [
    PERMISSIONS.VIEW_DONORS_REQUESTS, // read-only by convention in controllers
    PERMISSIONS.SUPPORT_INBOX,
    PERMISSIONS.SUPPORT_CALLS,
  ],
};

const SYSTEM_ROLE_LABELS = {
  platform_admin: "Platform admin",
  engineering_admin: "Engineering admin",
  medical_reviewer: "Medical reviewer",
  support_agent: "Support agent",
};

// ---- custom roles (cached) ----
let customRoles = {}; // key -> permissions[]
let loadedAt = 0;
const TTL_MS = 15000;

/**
 * What a stored role allows. A role saved before suspending and monitoring were separate
 * could do both with "Approve verification", and keeps them until someone saves it again.
 */
function permissionsOfRole(doc) {
  const known = (doc.permissions || []).filter((p) => Object.values(PERMISSIONS).includes(p));
  if (doc.organizationsSplit || !known.includes(PERMISSIONS.APPROVE_VERIFICATION)) return known;
  return [...new Set([...known, PERMISSIONS.SUSPEND_ORGANIZATIONS, PERMISSIONS.MONITOR_ORGANIZATIONS])];
}

async function refreshCustomRoles() {
  try {
    const Role = require("../models/roleModel");
    const docs = await Role.find().select("key permissions organizationsSplit").lean();
    const next = {};
    docs.forEach((d) => { next[d.key] = permissionsOfRole(d); });
    customRoles = next;
    loadedAt = Date.now();
  } catch (_) {
    // Keep serving the last good cache rather than locking everyone out.
  }
}

// Cheap guard called by the auth middleware: refreshes at most once per TTL.
async function ensureRolesFresh() {
  if (Date.now() - loadedAt > TTL_MS) await refreshCustomRoles();
}

function permissionsFor(role) {
  return ROLE_PERMISSIONS[role] || customRoles[role] || [];
}

function roleHasPermission(role, permission) {
  return permissionsFor(role).includes(permission);
}

function isSystemRole(role) {
  return Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, role);
}

module.exports = {
  PERMISSIONS, PERMISSION_CATALOG, ROLE_PERMISSIONS, SYSTEM_ROLE_LABELS,
  roleHasPermission, permissionsFor, isSystemRole, permissionsOfRole, refreshCustomRoles, ensureRolesFresh,
};
