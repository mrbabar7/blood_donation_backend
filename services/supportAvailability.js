const SupportCall = require("../models/supportCallModel");
const Admin = require("../models/adminModel");
const AdminSession = require("../models/adminSessionModel");
const PlatformSettings = require("../models/platformSettingsModel");
const { permissionsFor, isSystemRole, refreshCustomRoles, PERMISSIONS } = require("../config/adminPermissions");

// Who can answer a support call at this moment. This is the only place that decides it: the
// message users see before calling, the agents a call rings, and the numbers and status in the
// dashboard all come from evaluate().
//
// An agent is free when all of these are true together:
//   - support calls are turned on in App control,
//   - the account is active and its current role has the "Support calls" permission,
//   - the dashboard session is still signed in,
//   - the dashboard is connected and answers a check sent to it now,
//   - the agent's own choice is Available (kept on the account, so it survives a refresh),
//   - the agent is not on a support call.
//
// State for users: available | busy (agents are on, all on calls) | unavailable | disabled |
// unknown (it could not be worked out, never shown as available).

const ADMIN_ROOM = "admins";
const WATCH_ROOM = "support_availability";
const PING_MS = Number(process.env.SUPPORT_AGENT_PING_MS) || 2500;
const FRESH_MS = 2000;

let io = null;
let last = { state: "unknown", agents: [], at: 0 };
let running = null;
let again = false;
const listeners = [];

const agentSockets = () => [...io.sockets.sockets.values()].filter((s) => s.data && s.data.adminId);

/** The sockets whose account, role and session may take calls right now, with the account. */
async function allowed(sockets, settings) {
  const ids = (key) => [...new Set(sockets.map((s) => s.data[key]).filter(Boolean))];
  const [admins, sessions] = await Promise.all([
    Admin.find({ _id: { $in: ids("adminId") }, status: "active" }).select("name role supportStatus").lean(),
    AdminSession.find({ _id: { $in: ids("adminSessionId") }, revoked: false }).select("adminId lastActivityAt").lean(),
  ]);
  // A custom role may have been changed moments ago, possibly on another server.
  if (admins.some((a) => !isSystemRole(a.role))) await refreshCustomRoles();
  const people = new Map(admins.filter((a) => permissionsFor(a.role).includes(PERMISSIONS.SUPPORT_CALLS)).map((a) => [String(a._id), a]));
  // The same idle limit as middlewares/adminAuthMiddleware.js: past it the next click signs them out.
  const idleMs = ((settings && settings.autoLockAdminSessionMinutes) || 0) * 60000;
  const signedIn = new Map(sessions.filter((s) => !idleMs || Date.now() - new Date(s.lastActivityAt).getTime() <= idleMs).map((s) => [String(s._id), String(s.adminId)]));
  const out = new Map();
  for (const s of sockets) {
    const { adminId, adminSessionId } = s.data;
    // Tokens issued before sessions existed carry no session, as in the REST check.
    if (people.has(adminId) && (!adminSessionId || signedIn.get(adminSessionId) === adminId)) out.set(s.id, people.get(adminId));
  }
  return out;
}

const readSettings = () => PlatformSettings.findOne().select("supportCallsEnabled autoLockAdminSessionMinutes").lean();

/** Checked again when an agent answers: may this socket take a call? */
async function mayTakeCalls(socket) {
  return (await allowed([socket], await readSettings())).has(socket.id);
}

/** True when the dashboard behind this socket replies. A connection can look open after it has died. */
function answers(socket) {
  // A dashboard page loaded before this check existed can't reply; it is judged by its connection.
  if (!socket.data.answersPing) return Promise.resolve(true);
  return new Promise((resolve) => {
    io.to(socket.id).timeout(PING_MS).emit("support_call:ping", (err, replies) => resolve(!err && replies.length > 0));
  });
}

/** Works everything out from the database and the live connections of every server. */
async function evaluate() {
  if (!io) return { state: "unknown", agents: [], at: 0 };
  const [settings, connected] = await Promise.all([readSettings(), io.in(ADMIN_ROOM).fetchSockets()]);
  const sockets = connected.filter((s) => s.data && s.data.adminId);
  const [may, live] = await Promise.all([
    allowed(sockets, settings),
    SupportCall.find({ status: "active", agentId: { $in: [...new Set(sockets.map((s) => s.data.adminId))] } }).select("agentId").lean(),
  ]);
  const onCall = new Map(live.map((c) => [String(c.agentId), String(c._id)]));
  const enabled = !settings || settings.supportCallsEnabled !== false;
  const agents = await Promise.all(sockets.map(async (s) => {
    const account = may.get(s.id);
    const agent = {
      socketId: s.id, adminId: s.data.adminId, canTakeCalls: !!account,
      available: !!account && account.supportStatus !== "away", callId: onCall.get(s.data.adminId) || null, free: false,
    };
    agent.free = enabled && agent.available && !agent.callId && (await answers(s));
    return agent;
  }));
  const state = !enabled ? "disabled"
    : agents.some((a) => a.free) ? "available"
      : agents.some((a) => a.available && a.callId) ? "busy" : "unavailable";
  return { state, agents, at: Date.now() };
}

const freeCount = (r) => new Set(r.agents.filter((a) => a.free).map((a) => a.adminId)).size;

async function publish() {
  const before = last;
  try {
    last = await evaluate();
  } catch (err) {
    console.error("[support_call] availability check failed:", err.message);
    last = { state: "unknown", agents: [], at: Date.now() };
  }
  if (last.state !== before.state) io.to(WATCH_ROOM).emit("support_call:availability", { state: last.state });
  if (last.state === "unknown") return;
  if (last.state !== before.state || freeCount(last) !== freeCount(before)) {
    require("../controllers/admin/supportCallsController").bustCallStats();
    io.to(ADMIN_ROOM).emit("support_call:team_availability", { state: last.state, agentsOnline: freeCount(last) });
  }
  // Tell each dashboard on this server what its own status is, when that changed.
  const mine = new Map(last.agents.map((a) => [a.socketId, a]));
  for (const s of agentSockets()) {
    const a = mine.get(s.id);
    if (!a) continue;
    s.data.canTakeCalls = a.canTakeCalls;
    const status = { canTakeCalls: a.canTakeCalls, available: a.available, callId: a.callId };
    const key = JSON.stringify(status);
    if (s.supportStatusSent === key) continue;
    s.supportStatusSent = key;
    s.emit("support_call:status", status);
  }
  for (const fn of listeners) await fn(last);
}

/** Works availability out again and tells whoever is watching. Calls that overlap share one more run. */
function refresh() {
  if (!io) return Promise.resolve();
  if (running) { again = true; return running; }
  running = (async () => {
    do { again = false; await publish(); } while (again);
  })().catch((err) => console.error("[support_call] availability update failed:", err.message)).finally(() => { running = null; });
  return running;
}

/** The last answer when it is only moments old, otherwise a new one. */
async function current() {
  if (Date.now() - last.at > FRESH_MS) await refresh();
  return last;
}

async function agentsOnline() {
  return freeCount(await current());
}

module.exports = {
  ADMIN_ROOM, WATCH_ROOM,
  attach: (server) => { io = server; },
  onChange: (fn) => { listeners.push(fn); },
  evaluate, refresh, current, mayTakeCalls, agentsOnline,
};
