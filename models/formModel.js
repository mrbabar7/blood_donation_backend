// models/donorModel.js
const mongoose = require("mongoose");

const donorSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    fullName: { type: String, required: true },
    age: { type: Number, required: true },
    gender: { type: String, required: true },
    bloodType: { type: String, required: true },
    mobileNumber: { type: String, required: true },
    province: { type: String, required: true },
    district: { type: String, required: true },
    // Real device GPS captured at registration (optional — powers real distance
    // search instead of a slider that does nothing). Not required so existing
    // donors without it keep working exactly as before.
    location: {
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
    },
    // GeoJSON mirror of `location` ([lng, lat]) that powers the indexed
    // $geoNear query behind GET /seeker/nearby-donors. Never written by
    // clients: the pre-save hook below derives it from `location`, and
    // utils/donorGeo.js backfills it for donors saved before it existed.
    // `default: undefined` matters: an empty `coordinates: []` would make the
    // 2dsphere index reject the document.
    geo: {
      type: { type: String, enum: ["Point"], default: undefined },
      coordinates: { type: [Number], default: undefined },
    },
    profilePicture: { type: String, default: "" },
    isAvailable: { type: Boolean, default: true },
    // The donor's own Availability switch (new Request Lifecycle, blocker TB-4).
    // null = never set since Phase 1: derived from isAvailable and the rest window
    // by utils/availabilitySwitch.js, so no donor document has to be migrated.
    // `isAvailable` stays the field old app builds read.
    availabilitySwitch: { type: Boolean, default: null },
    isOnline: { type: Boolean, default: false },
    lastSeen: { type: Date, default: Date.now },
    livesSaved: { type: Number, default: 0 },
    rating: { type: Number, default: 0 },
    totalRatings: { type: Number, default: 0 },
    lastDonationDate: { type: Date, default: null },
    nextAvailableDate: { type: Date, default: null },
    // Set to false on each completed donation and to true once the resulting
    // rest window has been reconciled back to "available" (see
    // services/donorAvailabilityService.js). Makes that transition one-shot, so a
    // donor who later switches themselves off is never flipped back on.
    availabilityReconciled: { type: Boolean, default: false },
    // Admin account controls (Donor Detail screen). All additive/defaulted so
    // every existing donor document keeps working unchanged.
    isSuspended: { type: Boolean, default: false },
    isFlagged: { type: Boolean, default: false },
    flagReason: { type: String, default: "" },
    appearsInPublicSearch: { type: Boolean, default: true },
    pushNotificationsEnabled: { type: Boolean, default: true },
    // Privacy & data screen. "nearby" = only seekers within 15 km see this
    // donor (when the seeker's GPS is known); "city" = anyone searching this
    // donor's city; "hidden" mirrors appearsInPublicSearch=false. Existing
    // donors default to "city", which behaves like the old always-visible
    // search, so nothing changes for them until they pick another option.
    visibilityScope: { type: String, enum: ["nearby", "city", "hidden"], default: "city" },
    // false = seekers see an approximate distance band instead of exact km.
    showExactDistance: { type: Boolean, default: true },
    referralCount: { type: Number, default: 0 },
    // Digital donor card (PK-LHR-4821). Generated once, server-side, the first
    // time the donor is saved (or the first time an older donor opens the
    // card). Never writable from the client.
    donorCode: { type: String, unique: true, sparse: true, index: true },
    cardIssuedAt: { type: Date, default: null },
    // Stamped each time a partner scans the donor's QR (GET /donors/verify/:id).
    cardVerifiedAt: { type: Date, default: null },

    // ---- Voluntary vs Compensation donors (request-flow feature) ----
    // VOLUNTARY (فی سبیل اللہ) or COMPENSATION (معاوضہ / سفری خرچ). The word "Paid"
    // is never used. Client-writable (registration / edit profile), validated below.
    donorType: { type: String, enum: ["VOLUNTARY", "COMPENSATION"], default: "VOLUNTARY" },
    // Optional travel-cost range for COMPENSATION donors. Fixed choices only, no free text.
    compensationRange: { type: String, enum: [null, "500", "1000", "1500", "2000"], default: null },
    // ---- Server-managed (a pre-save guard below stops clients from writing them) ----
    // Derived from donorType + fraud state; gives VOLUNTARY donors the green badge.
    badge: { type: String, enum: [null, "VOLUNTARY_HERO"], default: "VOLUNTARY_HERO" },
    // Reviewed + confirmed money-demand strikes. Two confirmed strikes = permanent blacklist.
    // (Kept: the badge derivation and the search filters below still read them.)
    confirmedFraudStrikes: { type: Number, default: 0 },
    isBlacklisted: { type: Boolean, default: false },
    blacklistedAt: { type: Date, default: null },

    // ---- Blood requests ----
    // Commitment Lock (FD 8, D-22): the card the donor is committed to, from Choose the
    // Seeker until the commitment ends. Claimed with a conditional update (null -> id),
    // so a donor can never hold two Locks.
    // Server-managed.
    commitmentCardId: { type: mongoose.Schema.Types.ObjectId, ref: "DonationRequest", default: null },
    // Non-cooperation restriction (FD 13, Q-ADM-4): until this time the donor gets no
    // new requests and is hidden from discovery. Set and lifted only by an Admin.
    // Server-managed.
    requestRestrictedUntil: { type: Date, default: null },
    // Closed - Unverified presumed rest (T-32): the card it came from, so an Admin
    // can lift exactly that rest early (Q-ADM-1, Q-ADM-2). Server-managed.
    presumedRestCardId: { type: mongoose.Schema.Types.ObjectId, ref: "DonationRequest", default: null },
  },
  { timestamps: true },
);

// PK-<first 3 letters of district>-<4 digits>, retried until unique.
donorSchema.statics.generateDonorCode = async function (district) {
  const city = String(district || "XXX").replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase().padEnd(3, "X");
  for (let i = 0; i < 25; i++) {
    const code = `PK-${city}-${String(Math.floor(Math.random() * 10000)).padStart(4, "0")}`;
    // eslint-disable-next-line no-await-in-loop
    if (!(await this.exists({ donorCode: code }))) return code;
  }
  return `PK-${city}-${Date.now().toString().slice(-6)}`;
};

// Gives every new donor a code and an issue date.
// (async-only: Mongoose 9 pre hooks don't take a next() callback.)
donorSchema.pre("save", async function () {
  if (!this.donorCode) this.donorCode = await this.constructor.generateDonorCode(this.district);
  if (!this.cardIssuedAt) this.cardIssuedAt = new Date();
});

// Keeps the GeoJSON `geo` field in step with `location` on every save
// (registration + profile edits both go through save()). Invalid / missing
// coordinates remove `geo`, so the donor simply drops out of the geo index
// and is served by the no-coordinates "area" segment instead.
donorSchema.pre("save", function () {
  // Always re-derived (cheap), so a client can never inject its own `geo`.
  const lat = this.location ? this.location.latitude : null;
  const lng = this.location ? this.location.longitude : null;
  const valid =
    typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0);
  this.geo = valid ? { type: "Point", coordinates: [lng, lat] } : undefined;
});

// ---------------------------------------------------------------------------
// Server-managed guard. badge / blacklist / fraud counters, the Commitment Lock
// and the request restriction are owned by the backend (which writes them
// with atomic updateOne / findOneAndUpdate calls that bypass this hook). Registration
// and edit-profile both go through save(), so without this guard a client could send
// {commitmentCardId: null} or {requestRestrictedUntil: null} in the body and wipe
// its own restriction. The hook restores the stored value for any such field, then
// re-derives `badge` and keeps compensationRange consistent.
// ---------------------------------------------------------------------------
const SERVER_MANAGED_DONOR_FIELDS = [
  "badge",
  "confirmedFraudStrikes",
  "isBlacklisted",
  "blacklistedAt",
  "commitmentCardId",
  "requestRestrictedUntil",
  "presumedRestCardId",
  "isSuspended",
  "isFlagged",
  "flagReason",
  "rating",
  "totalRatings",
  "livesSaved",
  "referralCount",
  "lastDonationDate",
];
const SERVER_MANAGED_DEFAULTS = {
  badge: null,
  confirmedFraudStrikes: 0,
  isBlacklisted: false,
  blacklistedAt: null,
  commitmentCardId: null,
  requestRestrictedUntil: null,
  presumedRestCardId: null,
  isSuspended: false,
  isFlagged: false,
  flagReason: "",
  rating: 0,
  totalRatings: 0,
  livesSaved: 0,
  referralCount: 0,
  lastDonationDate: null,
};

donorSchema.post("init", function (doc) {
  doc.$locals = doc.$locals || {};
  doc.$locals.managedOriginal = {};
  SERVER_MANAGED_DONOR_FIELDS.forEach((k) => {
    doc.$locals.managedOriginal[k] = doc.get(k);
  });
});

donorSchema.pre("save", function () {
  if (!(this.$locals && this.$locals.serverWrite)) {
    const original = (this.$locals && this.$locals.managedOriginal) || SERVER_MANAGED_DEFAULTS;
    SERVER_MANAGED_DONOR_FIELDS.forEach((k) => {
      if (this.isNew || this.isModified(k)) {
        this.set(k, original[k] !== undefined ? original[k] : SERVER_MANAGED_DEFAULTS[k]);
      }
    });
  }
  if (this.donorType !== "COMPENSATION") this.compensationRange = null;
  const clean = !this.isBlacklisted && (this.confirmedFraudStrikes || 0) < 2;
  this.badge = this.donorType === "VOLUNTARY" && clean ? "VOLUNTARY_HERO" : null;
});

const requestSchema = new mongoose.Schema(
  {
    seekerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    donorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Donor",
      required: true,
    },
    requestedBloodType: { type: String, required: true },
    seekerName: { type: String, required: true },
    seekerPhone: { type: String, required: true },
    seekerLocation: {
      province: { type: String, required: true },
      city: { type: String, required: true },
      addressLine: { type: String, required: true },
      coords: { latitude: { type: Number, default: null, min: -90, max: 90 }, longitude: { type: Number, default: null, min: -180, max: 180 } },
    },
    // "Hide from My List" (owner decision D-3, 20 Dec 2026). Request history is never
    // deleted by users: hiding only removes the card from that user's own list.
    // seekerHiddenAt is the seeker's flag and donorDismissedAt the donor's. Neither
    // affects the other participant, Admin views or the audit trail (models/requestEventModel.js).
    seekerHiddenAt: { type: Date, default: null },
    donorDismissedAt: { type: Date, default: null },
    // Stamped by the Request Lifecycle when the arrangement is confirmed: from then on
    // the donor sees the seeker's full address (FD §15, Q-DISC-2). Phone numbers are
    // never shared (services/requestLifecycle/view.js).
    contactRevealedAt: { type: Date, default: null },
    // The donor deleted their whole account, not only the donor profile
    // (services/accountDeletion.js). The seeker's side needs no flag: seekerId is a User.
    donorAccountDeletedAt: { type: Date, default: undefined },

    isRated: { type: Boolean, default: false }, // Tracks if seeker gave rating for this donation
    rating: { type: Number, default: 0 }, // Rating score given for this request

    // Marks a card of the Request Lifecycle; its state is in `lc`. Written only by
    // services/requestLifecycle, and named by every query on this collection.
    engine: { type: String, enum: ["v2"], default: "v2" },
    // "<seekerUserId>:<donorId>" while a card is not final; removed when it
    // ends. A unique index on it makes D-3 (the same donor is never in two active
    // requests from the same seeker) hold even when two sends race.
    v2OpenPair: { type: String, default: undefined },
    // The Unit's id while a card of a Streak or a multi-unit Appointment is not final: a
    // unique index on it keeps one card per Unit (OC-1, Q-APT-6) even when two sends race.
    v2OpenUnit: { type: String, default: undefined },
    // The card's state (FD sections 4-9).
    lc: {
      type: new mongoose.Schema(
        {
          method: { type: String, enum: ["simple", "appointment", "streak"], required: true },
          parentRequestId: { type: mongoose.Schema.Types.ObjectId, ref: "BloodRequest", required: true },
          unitId: { type: mongoose.Schema.Types.ObjectId, ref: "RequestUnit", required: true },
          // Non-final stage; null once the card has a final status.
          stage: {
            type: String,
            enum: [null, "pending", "accepted", "seeker_selected", "arrangement_confirmed", "donation_started", "needs_attention"],
            default: "pending",
          },
          label: {
            type: String,
            enum: [null, "waiting_for_seeker_decision", "committed_elsewhere", "failure_reported", "frozen_campaign"],
            default: null,
          },
          // On Hold is an overlay with separately tracked reasons (D-41).
          holdReasons: { type: [{ type: String, enum: ["donor_busy", "unit_being_arranged"] }], default: [] },
          heldAt: { type: Date, default: null },
          // The single running countdown of the card (D-11 (3)).
          deadline: {
            kind: { type: String, default: null },
            startedAt: { type: Date, default: null },
            at: { type: Date, default: null },
            pausedRemainingMs: { type: Number, default: null },
            // Streak: the window ends AT the Campaign Deadline, so the campaign decides (FD 11.5)
            capped: { type: Boolean, default: undefined },
          },
          // Streak: the shared Campaign Deadline (null = Unlimited) and, while frozen at
          // the CD, the countdown the card had before (FD 11.5).
          cd: { type: Date, default: null },
          frozenFrom: {
            type: new mongoose.Schema({ kind: { type: String, default: null }, at: { type: Date, default: null } }, { _id: false }),
            default: null,
          },
          // Appointment: the date and its fixed times, which never pause (FD 10, I.4).
          appt: {
            type: new mongoose.Schema(
              {
                date: { type: String, default: null },
                cutoff: { type: Date, default: null },
                chooseOpensAt: { type: Date, default: null },
                dateEnd: { type: Date, default: null },
                multiUnit: { type: Boolean, default: false },
              },
              { _id: false },
            ),
            default: undefined,
          },
          // Unlimited Simple Pending cards: the 72h check-in (Q-SIM-7).
          checkIn: {
            nextAt: { type: Date, default: null },
            promptedAt: { type: Date, default: null },
            prompts: { type: Number, default: 0 },
          },
          lastRemindSeekerAt: { type: Date, default: null },
          // When the worker must look at this card next (indexed; null when nothing is due).
          nextDeadlineAt: { type: Date, default: null },
          validity: {
            hours: { type: Number, default: null },
            unlimited: { type: Boolean, default: false },
          },
          t1ExpiresAt: { type: Date, default: null },
          // Active (non-Hold) lifetime used by the 7-day rule (Simple).
          lifetimeMs: { type: Number, default: 0 },
          lifetimeSince: { type: Date, default: null },
          acceptedAt: { type: Date, default: null },
          selectedAt: { type: Date, default: null },
          confirmedAt: { type: Date, default: null },
          donationStartedAt: { type: Date, default: null },
          needsAttentionAt: { type: Date, default: null },
          needsAttentionReason: { type: String, default: null },
          // Failure report (T-28) and the other party's answer (T-29, T-30).
          failure: { type: mongoose.Schema.Types.Mixed, default: null },
          // Needs Attention statements, one per party, never edited (G.7).
          statements: {
            type: [
              new mongoose.Schema(
                {
                  role: { type: String, enum: ["seeker", "donor"] },
                  kind: { type: String, enum: ["happened", "not_happened"] },
                  via: String,
                  details: String,
                  at: Date,
                },
                { _id: false },
              ),
            ],
            default: undefined,
          },
          caseId: { type: mongoose.Schema.Types.ObjectId, ref: "AdminCase", default: null },
          t3Extensions: { type: Number, default: 0 },
          // Reminders already sent (key -> time) and when the next one is due (FD 6.4).
          reminders: { type: Map, of: Date, default: undefined },
          nextReminderAt: { type: Date, default: null },
          // Completed card: when the donor's 90 days end ("Eligible again", Q-NOT-21).
          eligibleAgainAt: { type: Date, default: null },
          final: {
            status: { type: String, default: null },
            at: { type: Date, default: null },
            byUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
            byKind: { type: String, enum: [null, "seeker", "donor", "system", "admin"], default: null },
            cause: { type: String, default: null },
            // An appeal changed the Admin outcome; the earlier status (Q-ADM-5).
            appealedFrom: { type: String, default: null },
          },
          // Optimistic concurrency: every transition is a compare-and-set on this.
          version: { type: Number, default: 0 },
        },
        { _id: false },
      ),
      default: undefined,
    },
  },
  { timestamps: true },
);

// Requests are never deleted automatically (owner decision D-3), so there is no TTL index.

// --- Speed/scale indexes (additive only — no query behavior changes) ---
// These mirror exactly what the donor queries
// already filter/sort by. Without them Mongo does a full collection scan
// on every search, which is fine with a handful of test donors but is
// exactly what turns into multi-second "hanging" requests once the donor
// collection grows into the thousands/millions — the query logic doesn't
// change at all, it just stops scanning every document to answer it.
donorSchema.index({ bloodType: 1, isAvailable: 1, appearsInPublicSearch: 1 });
donorSchema.index({ province: 1, district: 1 });
donorSchema.index({ isSuspended: 1, appearsInPublicSearch: 1 });
// Scheduled job: donors whose rest window has ended and not yet reconciled.
donorSchema.index({ nextAvailableDate: 1, availabilityReconciled: 1 });
// Nearby-donor feed (GET /seeker/nearby-donors): $geoNear needs the 2dsphere
// index (sparse by nature - donors without `geo` are skipped), and the
// no-coordinates/area segment sorts online-first then available-first.
donorSchema.index({ geo: "2dsphere" });
// Admin dashboard: "latest donors" feed + Donors screen sort, and the flagged-donors list.
donorSchema.index({ createdAt: -1 });
donorSchema.index({ isFlagged: 1 }, { partialFilterExpression: { isFlagged: true } });
donorSchema.index({ isOnline: -1, isAvailable: -1, _id: 1 });
// Request-flow wave selection (voluntary, available, not blacklisted).
donorSchema.index({ bloodType: 1, donorType: 1, isAvailable: 1, isBlacklisted: 1 });
// Donors to ask, page by page (services/requestLifecycle/donorPages.js): walked in name
// order. The area fields let the city be checked on the index, without reading donors.
donorSchema.index({ bloodType: 1, fullName: 1, _id: 1, district: 1, province: 1 });
requestSchema.index({ seekerId: 1, donorId: 1 });
// Seeker list queries skip rows the seeker hid from their own list.
requestSchema.index({ seekerId: 1, seekerHiddenAt: 1, createdAt: -1 });
// Donor / seeker history + request lists sort newest-first per user; without these
// MongoDB had to sort every one of a user's requests in memory on each load.
requestSchema.index({ donorId: 1, createdAt: -1 });
requestSchema.index({ seekerId: 1, createdAt: -1 });
// Admin dashboard: "latest requests" feed / monthly outcomes.
requestSchema.index({ createdAt: -1 });
// Card indexes.
requestSchema.index(
  { "lc.nextDeadlineAt": 1 },
  { partialFilterExpression: { engine: "v2", "lc.nextDeadlineAt": { $type: "date" } } },
);
requestSchema.index({ "lc.unitId": 1, createdAt: 1 }, { partialFilterExpression: { engine: "v2" } });
requestSchema.index({ donorId: 1, "lc.stage": 1 }, { partialFilterExpression: { engine: "v2" } });
requestSchema.index(
  { "lc.nextReminderAt": 1 },
  { partialFilterExpression: { engine: "v2", "lc.nextReminderAt": { $type: "date" } } },
);
requestSchema.index({ v2OpenPair: 1 }, { unique: true, partialFilterExpression: { v2OpenPair: { $type: "string" } } });
requestSchema.index({ v2OpenUnit: 1 }, { unique: true, partialFilterExpression: { v2OpenUnit: { $type: "string" } } });
// The worker's repair pass reads the held cards and the locked donors (repair.js).
requestSchema.index({ "lc.heldAt": 1 }, { partialFilterExpression: { engine: "v2", "lc.heldAt": { $type: "date" } } });
donorSchema.index({ commitmentCardId: 1 }, { partialFilterExpression: { commitmentCardId: { $type: "objectId" } } });
requestSchema.index({ seekerId: 1, donorId: 1, "lc.stage": 1 }, { partialFilterExpression: { engine: "v2" } });

const Donor = mongoose.model("Donor", donorSchema);
const DonationRequest = mongoose.model("DonationRequest", requestSchema);

module.exports = { Donor, DonationRequest };
