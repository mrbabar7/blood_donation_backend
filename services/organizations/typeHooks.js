// What each organization type must do when it stops serving the public, so the shared
// review, membership and branch code doesn't need to know every type's details.
//   - closeWaiting: the organization was suspended or lost its owner. Requests nobody
//     answered yet are closed and the people who asked are told to look elsewhere.
//   - closeForBranch: a branch closed. Its open requests end.
const HOOKS = {
  ambulance: () => require("./trips"),
  hospital: () => require("./careRequests"),
};

async function closeWaiting(org, reason, { now = Date.now() } = {}) {
  const mod = org && HOOKS[org.type];
  if (!mod) return 0;
  return mod().closeWaiting(org._id, reason, { now });
}

async function closeForBranch(org, branchId, reason, { now = Date.now() } = {}) {
  const mod = org && HOOKS[org.type];
  if (!mod) return 0;
  return mod().closeForBranch(branchId, reason, { now });
}

module.exports = { closeWaiting, closeForBranch };
