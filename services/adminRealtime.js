// Live updates for the admin dashboard WITHOUT touching the controllers that change the data.
//
// A global Mongoose plugin watches the collections the dashboard cares about. When a document is
// created / changed / deleted it:
//   - emits a tiny `admin:data` event ({ entity, op }) to signed-in admins, so open dashboard pages
//     refresh themselves (throttled — a burst of writes becomes one event), and
//   - for a few important creations (a new organisation to verify, a chat flag, a privacy request,
//     a new support message) raises a persistent admin notification.
//
// IMPORTANT: this file must be required BEFORE any model is compiled (server.js does it right after
// dotenv) because Mongoose applies global plugins only to models created after registration.
// Nothing here can throw into a request: every hook is wrapped.
const mongoose = require("mongoose");

// modelName -> { entity, watchUpdates }  (User/Donor: creations only, their presence flags change constantly)
const WATCH = {
  User: { entity: "users", watchUpdates: false },
  Donor: { entity: "donors", watchUpdates: false },
  DonationRequest: { entity: "requests", watchUpdates: true },
  Hospital: { entity: "verification", watchUpdates: true },
  BloodBank: { entity: "verification", watchUpdates: true },
  Ambulance: { entity: "verification", watchUpdates: true },
  NGO: { entity: "verification", watchUpdates: true },
  Review: { entity: "reviews", watchUpdates: true },
  OurHero: { entity: "heroes", watchUpdates: true },
  SupportMessage: { entity: "support", watchUpdates: false },
  SupportCall: { entity: "calls", watchUpdates: true },
  SupportConversation: { entity: "support", watchUpdates: true },
  ChatFlag: { entity: "safety", watchUpdates: true },
  DataRequest: { entity: "privacy", watchUpdates: true },
  Announcement: { entity: "content", watchUpdates: true },
  StaticPage: { entity: "content", watchUpdates: true },
  Region: { entity: "regions", watchUpdates: true },
};
const ORG_LABEL = { Hospital: "hospital", BloodBank: "blood bank", Ambulance: "ambulance service", NGO: "NGO" };

// ---- throttled emit ---------------------------------------------------------
const pending = new Map();
const THROTTLE_MS = Number(process.env.ADMIN_REALTIME_THROTTLE_MS) || 1200;
// Entities whose changes are triggered by a staff action or need quick attention. They clear the cached
// /admin/live counters at once so badges never lag behind what staff just did. High-volume entities (users,
// donors, requests) are deliberately NOT here — under heavy traffic that would defeat the cache; their counters
// refresh within the short cache window instead.
const BUST_LIVE = new Set(["verification", "support", "safety", "privacy"]);
function emitData(entity, op) {
  if (BUST_LIVE.has(entity)) { try { require("../utils/ttlCache").invalidate("admin:live"); } catch (_) {} }
  if (entity === "support") { try { const t = require("../utils/ttlCache"); t.invalidate("admin:support-stats"); t.invalidate("admin:support-counts"); } catch (_) {} }
  if (entity === "calls") {
    try { require("../utils/ttlCache").invalidate("admin:live"); require("../controllers/admin/supportCallsController").bustCallStats(); } catch (_) {}
  }
  const key = `${entity}:${op}`;
  if (pending.has(key)) return;
  pending.set(key, setTimeout(() => {
    pending.delete(key);
    try { require("./socketService").emitToAdmins("admin:data", { entity, op, at: Date.now() }); } catch (_) {}
  }, THROTTLE_MS));
  if (typeof pending.get(key).unref === "function") pending.get(key).unref();
}

// ---- notifications for creations -------------------------------------------
const supportSeen = new Map(); // userId -> ts (one notification per user per 2 minutes)
function onCreated(modelName, doc) {
  const notify = (p) => require("./adminNotificationService").notifyAdmins(p);
  if (ORG_LABEL[modelName]) {
    if (doc.isVerified) return;
    const label = ORG_LABEL[modelName];
    notify({ type: "org_submitted", category: "verification", severity: "warning", title: `New ${label} awaiting verification`, message: doc.name || "", link: "/verification", meta: { model: modelName, id: String(doc._id) } });
  } else if (modelName === "ChatFlag") {
    notify({ type: "chat_flag", category: "safety", severity: doc.severity === "high" ? "critical" : "warning", title: "A chat message was flagged", message: (doc.reasons || []).join(", "), link: "/chat-monitor", meta: { id: String(doc._id) } });
  } else if (modelName === "DataRequest") {
    notify({ type: "data_request", category: "security", severity: "warning", title: `New data ${doc.type} request`, message: doc.requesterName || "", link: "/privacy", meta: { id: String(doc._id) } });
  } else if (modelName === "SupportMessage") {
    if (doc.senderType !== "user" || doc.isInternalNote) return;
    const uid = String(doc.userId);
    const now = Date.now();
    if (now - (supportSeen.get(uid) || 0) < 120000) return;
    supportSeen.set(uid, now);
    if (supportSeen.size > 3000) for (const [k, t] of supportSeen) if (now - t > 600000) supportSeen.delete(k);
    notify({ type: "support_message", category: "support", severity: "info", title: `New support message from ${doc.senderName || "a user"}`, message: String(doc.text || "").slice(0, 140), link: "/support", meta: { userId: uid }, email: false });
  }
}

function plugin(schema) {
  try {
    schema.pre("save", function () {
      try { this.$locals = this.$locals || {}; this.$locals.__adminWasNew = !!this.isNew; } catch (_) {}
    });
    schema.post("save", function (doc) {
      try {
        const name = doc && doc.constructor && doc.constructor.modelName;
        const w = name && WATCH[name];
        if (!w) return;
        const wasNew = !!(doc.$locals && doc.$locals.__adminWasNew);
        if (wasNew) {
          emitData(w.entity, "created");
          onCreated(name, doc);
        } else if (w.watchUpdates) {
          emitData(w.entity, "updated");
        }
      } catch (_) {}
    });
    const queryHook = function () {
      try {
        const name = this && this.model && this.model.modelName;
        const w = name && WATCH[name];
        if (w && w.watchUpdates) emitData(w.entity, "updated");
      } catch (_) {}
    };
    schema.post(["updateOne", "updateMany", "findOneAndUpdate"], queryHook);
    schema.post(["deleteOne", "deleteMany", "findOneAndDelete"], { document: false, query: true }, queryHook);
  } catch (err) {
    console.error("[admin-realtime] could not attach hooks:", err && err.message);
  }
}

mongoose.plugin(plugin);

module.exports = { WATCH, emitData };
