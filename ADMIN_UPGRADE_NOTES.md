# Admin dashboard upgrade — backend notes

Everything here is **additive**: new fields have defaults, existing routes keep their paths and response
shapes, and with default settings the app behaves exactly as before.

## What was added
| Area | What it does |
|---|---|
| **Notification center** | Persistent feed (`AdminNotification`, 90-day TTL) + live push to admins over Socket.IO. Per-admin read/dismiss state and preferences. Delivery is permission-scoped (socket rooms `admins:perm:<permission>`; REST feed is filtered by role). |
| **Realtime** | `services/adminRealtime.js` is a global Mongoose plugin that emits a throttled `admin:data {entity, op}` event when users, donors, requests, organisations, reviews, heroes, support, flags etc. change — without editing any existing controller. |
| **Email center** | SMTP can be configured from the dashboard (password stored **AES-256-GCM encrypted**, never returned by the API). Falls back to `EMAIL_*` in `.env` when not used. Test connection / test email, delivery log (metadata only, 60-day TTL), staff alert emails. |
| **Email templates** | All 19 templates (EN + UR) listed, previewable, editable per language, resettable. Admin HTML is sanitised (allow-list). Security emails (OTP, sign-in, password/email change, account deletion) are **subject-only**. New templates: review approved / rejected / replied, staff alert, SMTP test. |
| **Reviews** | Optional approval workflow, approve / reject (with reason) / edit wording (original kept; rating is not editable) / public reply / hide / delete / bulk actions. Customers are notified in-app + by email. |
| **Our Heroes** | Featured flag, manual order, category, search + filters, bulk actions, stats. App order = featured → manual order → newest. |
| **Community hub** | `GET /admin/community/overview` — members, reviews, heroes, organisations, recent activity. |
| **App controls** | `reviewsEnabled`, `reviewsRequireApproval`, `heroesEnabled` in platform settings; exposed on `GET /app-config`. |

## Popup (announcement) fix
Problem: popups reappeared every time the app was killed and reopened, and "Don't show again" was ignored for
"once per session" / "always" popups.
- `GET /announcements/active` now returns a `version` per popup (its `updatedAt`). It changes when staff edit the
  popup, re-activate it, or press **Show again to everyone** (`POST /admin/announcements/:id/republish`).
- The app now saves what each user closed (popup id + version + login-session id) on the device. A popup is shown
  again only when: the **session changed** (new sign-in after sign-out/expiry, or an unticked "keep me signed in"
  launch; signed-out guests roll over after 24 h), or the **popup version changed**.
- "Don't show this again" hides that version until staff change it (survives new sessions). Non-dismissible popups
  are always shown.

## Support (chat + calls) upgrade — backend additions
All additive; existing responses only gained fields.
- `GET /admin/support/conversations` → `counts.urgent` (open chats with high/urgent priority).
- `GET /admin/support-calls` → new filters `userId` (one caller's history) and `needsAction=true` (missed, no outcome logged).
- `GET /admin/support-calls/stats?tz=Area/City` → adds `hourly` (today's calls per hour in the viewer's timezone),
  `agentsToday` (calls / talk time / avg wait per agent), `byDisposition` (30 days), `oldestMissedMinutes`.
- `GET /admin/support-calls/:id` → adds `history` (this caller's last 6 other calls) and `historyTotal`.
- NEW `GET /admin/support-calls/caller/:userId` → caller context for the incoming-call card (phone, blood group,
  district, how many times they've called / missed, whether a chat is open).
No new permissions: chat endpoints still need `support_inbox`, call endpoints `support_calls`.

## Performance pass (admin dashboard under high traffic)
Root causes found by reading the code, and what changed. Run `npm run test:perf`.

| Problem | Fix |
|---|---|
| `protectAdmin` ran up to **6 sequential DB operations on every admin API call** (admin, session, settings, allow-list, plus a **document save per request** when idle auto-lock is on) | `utils/adminAuthCache.js`: short single-flight caches (admin 5 s, session 5 s, settings 15 s, allow-list 30 s). Cached as plain snapshots — each request still gets its own private document. Team / role / session / allow-list / settings changes clear the cache **immediately on that server**; other instances pick them up within the TTL. "Last activity" is now written about once a minute instead of on every request. |
| `/admin/live` ran **14 count queries per admin per poll**; `isOnline` / `createdAt` counts on Users had no index (full scans) | Computed once per ~4 s for all admins; cleared at once when verification / support / flag / call data changes; new indexes (below). |
| Dashboard loaded **every request of the month and week into Node** to count/average them, in ~9 sequential round-trips | Database aggregations, one parallel batch, cached ~20 s across all admins. |
| Users screen role filter used `Donor.distinct("userId")` → ships every donor id to Node, breaks past MongoDB's 16 MB result limit | Database-side `$lookup` join (needs MongoDB 5.0+; **automatically falls back to the old method on older servers**). Pasted full emails use the email index; all other searches behave exactly as before. |
| Support stats averaged 30 days of conversations in Node; queue counts ran after, not alongside, the list | Aggregation + shared cache (5 s / 3 s), cleared on every support change; counts run in parallel and only "mine" is per-agent. |
| Analytics / Fraud / Community / Users summary: heavy, identical for every admin | `utils/cacheHandler.js` / `utils/ttlCache.js` single-flight caches (15–60 s); unfiltered totals use instant `estimatedDocumentCount()`; fraud `$group` may use disk and the flagged list is bounded. |
| Missing indexes behind all of the above | Users: `isOnline` (partial), `createdAt`, `lastSeen`, `isVerified`, `isBanned` (partial). Donors: `createdAt`, `isFlagged` (partial). Requests: `createdAt`, `status+createdAt`, `status+requestedAt`, `status+completedAt`. Support conversations / calls: inbox sort, unread, priority, waiting, callback queue, per-agent, per-caller. |

**Deploying the indexes:** Mongoose creates them at startup. On large collections run the first start in a
quiet period (index builds are online but use CPU/IO), or create them manually from `models/*.js`.
Indexes add a small cost to writes on `users`, `donors` and `donationrequests` — kept to the minimum set.

**Tuning knobs (env, all optional, milliseconds):** `ADMIN_AUTH_CACHE_MS`, `ADMIN_SESSION_CACHE_MS`,
`ADMIN_SETTINGS_CACHE_MS`, `ADMIN_ALLOWLIST_CACHE_MS`, `ADMIN_LIVE_CACHE_MS`, `ADMIN_DASHBOARD_CACHE_MS`,
`ADMIN_SUMMARY_CACHE_MS`, `ADMIN_SUPPORT_STATS_CACHE_MS`, `ADMIN_SUPPORT_COUNTS_CACHE_MS`,
`ADMIN_CALL_STATS_CACHE_MS`, `ADMIN_ANALYTICS_CACHE_MS`, `ADMIN_COMMUNITY_CACHE_MS`, `ADMIN_REALTIME_THROTTLE_MS`.
Caches are per server process. With several instances, a revoked session / disabled admin made on one instance is
enforced everywhere within ~5 s.

**Known remaining hotspots (not changed):** Analytics groups the whole requests collection (cached 60 s, but each
recompute is heavy); name search in Users is still a "contains" scan; broadcast audience building loads user ids
into memory (rare, deliberate action).

## New / changed files
New: `models/{adminNotification,emailSettings,emailLog,emailTemplateOverride}Model.js`,
`services/{adminNotificationService,adminRealtime}.js`, `utils/{secretBox,htmlSanitize}.js`,
`email-sender/{emailConfig,customTemplates,templateRegistry,extraTemplates}.js`,
`controllers/admin/{notifications,email,community,reviewsAdmin,heroesAdmin}Controller.js`, `tests/adminUpgrade.test.js`.

Edited (small, backward compatible): `server.js` (registers the realtime plugin first + warms caches),
`routes/adminRouter.js`, `routes/ourHeroesRouter.js`, `services/socketService.js` (permission rooms,
`emitToAdminPerm`), `email-sender/{emailService,mailer,templates}.js`, `controllers/reviewController.js`,
`controllers/ourHeroesController.js`, `controllers/appConfigController.js`,
`controllers/admin/settingsController.js` (cache clear), models `review`, `ourHero`, `platformSettings`.

## Setup
1. Run the new tests with `npm run test:admin` (the existing `npm run test:email` and heroes tests still pass).
2. **Set `ADMIN_DASHBOARD_URL`** in `.env` to your dashboard's origin (it is already used for CORS). Staff alert
   emails use it for their "Open in dashboard" link; without it the link is omitted.
3. Optional: `EMAIL_SETTINGS_KEY` — a long random string used to encrypt the SMTP password saved from the
   dashboard. If unset, `JWT_SECRET` is used. **If you rotate that key, re-enter the SMTP password.**
4. No migration is needed. Existing reviews read as "approved"; existing heroes are un-featured and un-ordered.
5. After deploying, open **Email center → SMTP settings**, enter your SMTP details (or leave "use my own SMTP"
   off to keep using `.env`), then press **Test connection** and **Send test email**.

## Behaviour notes
- **Approval is off by default** (`reviewsRequireApproval: false`), so reviews still publish instantly until you
  turn it on (Content → Reviews, or App control → Community). With it on, a customer editing the text of an
  approved review sends it back to "pending".
- Caches (review/hero switches 15–30 s, SMTP 30 s, templates 30 s) are per server process; on a multi-instance
  deployment another instance may take up to ~30 s to notice a change.
- Admin notification emails are throttled per recipient and alert type (default 5 min; set in Email center →
  Staff alerts) and are off until enabled.
- Permission needed: SMTP settings, alerts and delivery log → `edit_settings`; templates, reviews, heroes,
  community → `manage_content`. Notifications are visible to every admin but filtered to their role.
