// What each organization type must do when it stops serving the public, so the shared
// review, membership and branch code doesn't need to know every type's details.
//   - closeWaiting: the organization was suspended or lost its owner. Requests nobody
//     answered yet are closed and the people who asked are told to look elsewhere.
//   - closeForBranch: a branch closed. Its open requests end.
const HOOKS = {
  ambulance: () => require("./trips"),
  hospital: () => require("./careRequests"),
  // Only the new Blood Bank. A failure here must not stop a suspension: its job runs every
  // minute and closes what is left.
  bloodbank: () => {
    if (!require("../bloodBank/switch").isOn()) return null;
    const requests = require("../bloodBank/requests");
    const quiet = (fn) => (...args) => fn(...args).catch((err) => { console.error("[blood-bank] waiting requests not closed yet:", err.message); return 0; });
    return { closeWaiting: quiet(requests.closeWaiting), closeForBranch: quiet(requests.closeForBranch) };
  },
};

// `held` also closes requests with blood set aside, which otherwise stay for collection.
async function closeWaiting(org, reason, { now = Date.now(), held = false } = {}) {
  const mod = org && HOOKS[org.type] && HOOKS[org.type]();
  if (!mod) return 0;
  return mod.closeWaiting(org._id, reason, { now, held });
}

async function closeForBranch(org, branchId, reason, { now = Date.now(), held = false } = {}) {
  const mod = org && HOOKS[org.type] && HOOKS[org.type]();
  if (!mod) return 0;
  return mod.closeForBranch(branchId, reason, { now, held });
}

module.exports = { closeWaiting, closeForBranch };
