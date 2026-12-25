// The donor contact limit: one user can send blood requests to at most 100 donors in
// any hour, over all their devices and all request methods (owner decision, 25 Dec 2026).
//
//  - One donor who is really sent a request = 1. A 20-unit Streak to 20 donors = 20.
//  - Add / Find Another Donor and a new request to the same donor count again: that
//    donor is contacted again. Cancelling a request does not give its place back.
//  - A repeat of the same call is answered by the idempotency store and never gets
//    here. A send that is refused (donor not available, already requested, unit taken)
//    or fails gives its place back, so it costs nothing.
//  - The hour rolls: each place is free again exactly one hour after its request.
//  - All or nothing: when a send names more donors than places left, nothing is sent.
//
// Refused calls have their own, separate cap in routes/requestLifecycleRouter.js.
const { randomUUID } = require("node:crypto");

const LIMIT = 100;
const WINDOW_MS = 60 * 60 * 1000;

const ms = (d) => new Date(d).getTime();
const iso = (n) => (n == null ? null : new Date(n).toISOString());

/** What the app shows. `sends` are the times of the user's requests, any order. */
function summary(sends, now, wanted = 1) {
  const live = sends.map(ms).filter((x) => x > ms(now) - WINDOW_MS).sort((a, b) => a - b);
  const used = live.length;
  const over = used + wanted - LIMIT;
  return {
    limit: LIMIT,
    windowMinutes: WINDOW_MS / 60000,
    used,
    remaining: Math.max(0, LIMIT - used),
    // When the next place is free again, and when all of them are
    nextFreeAt: used ? iso(live[0] + WINDOW_MS) : null,
    resetsAt: used ? iso(live[used - 1] + WINDOW_MS) : null,
    // When `wanted` donors can be asked at once; null when they can now, or never can
    availableAt: over > 0 && wanted <= LIMIT ? iso(live[over - 1] + WINDOW_MS) : null,
  };
}

function createSendLimit({ repo, clock }) {
  const since = (now) => new Date(ms(now) - WINDOW_MS);

  async function status(userId, wanted = 1) {
    const now = clock();
    return summary(await repo.listSends(userId, since(now)), now, wanted);
  }

  /**
   * Takes `count` places, or refuses with SEND_LIMIT_REACHED. The caller calls
   * `sent()` for each request really sent and always `done()` at the end, which gives
   * the other places back.
   */
  async function reserve(userId, count) {
    const now = clock();
    const tokens = Array.from({ length: count }, () => randomUUID());
    const ok = await repo.reserveSends(userId, { tokens, now, since: since(now), limit: LIMIT, keepUntil: new Date(ms(now) + 2 * WINDOW_MS) });
    if (!ok) {
      const sendLimit = await status(userId, count);
      if (sendLimit.availableAt) await repo.setSendNotifyAt(userId, new Date(sendLimit.availableAt));
      return { ok: false, status: 429, code: "SEND_LIMIT_REACHED", requested: count, sendLimit };
    }
    let used = 0;
    return {
      ok: true,
      sent: () => (used += 1),
      done: async () => {
        // If this fails the places free themselves within the hour
        if (used < tokens.length) await repo.releaseSends(userId, tokens.slice(used)).catch(() => {});
      },
    };
  }

  return { status, reserve };
}

module.exports = { createSendLimit, summary, LIMIT, WINDOW_MS };
