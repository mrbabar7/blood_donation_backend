// Short-lived, single-flight caches for the data every admin API request needs to authenticate:
// the admin account, their session, the platform settings and the IP allow-list.
//
// Before this, EVERY admin request (a dashboard page fires several at once) ran up to six sequential
// database operations, including a settings lookup and — when idle auto-lock is on — a document SAVE.
// Now concurrent requests share one lookup per TTL window.
//
// Safety:
//  - TTLs are short (5-30 s) so a change made on another server instance is picked up quickly.
//  - Changes made in THIS process (disable an admin, change a role, revoke sessions, edit the allow-list or
//    settings) call clearAll()/bust*() so they take effect immediately.
//  - Only plain snapshots are cached. Callers rebuild a private document per request (Model.hydrate), so a
//    controller that mutates req.admin never corrupts what other requests see.
class SingleFlightTtl {
  constructor(ttlMs, max = 500) { this.ttl = ttlMs; this.max = max; this.store = new Map(); this.inflight = new Map(); }
  async get(key, loader) {
    const now = Date.now();
    const hit = this.store.get(key);
    if (hit && hit.exp > now) return hit.value;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = (async () => {
      try {
        const value = await loader();
        if (this.store.size >= this.max) this.store.delete(this.store.keys().next().value);
        this.store.set(key, { value, exp: Date.now() + this.ttl });
        return value;
      } finally { this.inflight.delete(key); }
    })();
    this.inflight.set(key, p);
    return p;
  }
  peek(key) { const h = this.store.get(key); return h && h.exp > Date.now() ? h.value : undefined; }
  bust(key) { this.store.delete(key); this.inflight.delete(key); }
  clear() { this.store.clear(); this.inflight.clear(); }
}

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
const admins = new SingleFlightTtl(num(process.env.ADMIN_AUTH_CACHE_MS, 5000));
const sessions = new SingleFlightTtl(num(process.env.ADMIN_SESSION_CACHE_MS, 5000), 2000);
const settings = new SingleFlightTtl(num(process.env.ADMIN_SETTINGS_CACHE_MS, 15000), 5);
const allowlist = new SingleFlightTtl(num(process.env.ADMIN_ALLOWLIST_CACHE_MS, 30000), 5);

module.exports = {
  admin: (id, loader) => admins.get(String(id), loader),
  session: (id, loader) => sessions.get(String(id), loader),
  settings: (loader) => settings.get("s", loader),
  allowlist: (loader) => allowlist.get("a", loader),
  peekSession: (id) => sessions.peek(String(id)),
  bustAdmin: (id) => admins.bust(String(id)),
  bustSession: (id) => sessions.bust(String(id)),
  bustSettings: () => settings.clear(),
  bustAllowlist: () => allowlist.clear(),
  // For rare, consequential changes (team/role/session edits): drop everything.
  clearAll: () => { admins.clear(); sessions.clear(); settings.clear(); allowlist.clear(); },
};
