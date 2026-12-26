const mongoose = require("mongoose");
const { BLOOD_GROUPS, COMPONENTS } = require("./bloodBatchModel");

// A person asks one blood bank branch for blood. Nothing is set aside until the bank holds
// bags; from then on the same record is a reservation. It shares nothing with the
// Donor-Seeker Request Lifecycle.
//
//   sent -> checking -> held -> ready -> collected
//             <-> needs_info
//   closed another way: cancelled (by the person), not_provided (by the bank or the
//   platform), not_answered (time ran out before a hold), not_collected (after one)
//
// It never stores a patient's name, age or illness, or any CNIC.
const WAITING = ["sent", "checking", "needs_info"];
const RESERVED = ["held", "ready"];
const CLOSED = ["collected", "cancelled", "not_provided", "not_answered", "not_collected"];
const STATUSES = [...WAITING, ...RESERVED, ...CLOSED];
const URGENCIES = ["urgent", "planned"];
const ANY_COMPONENT = "not_sure"; // the bank decides when it holds bags

const id = mongoose.Schema.Types.ObjectId;
const requestSchema = new mongoose.Schema(
  {
    number: { type: String, required: true }, // shown to people, "BB-7KQ2MX"
    userId: { type: id, required: true },
    organizationId: { type: id, required: true },
    branchId: { type: id, required: true },
    bankName: { type: String, required: true },
    branchName: { type: String, required: true },

    bloodGroup: { type: String, enum: BLOOD_GROUPS, required: true },
    component: { type: String, enum: [...COMPONENTS, ANY_COMPONENT], required: true },
    units: { type: Number, required: true, min: 1 },
    urgency: { type: String, enum: URGENCIES, required: true },
    neededOn: { type: String, default: "" }, // YYYY-MM-DD, planned only
    contactName: { type: String, default: "", maxlength: 80 },
    contactPhone: { type: String, default: "", maxlength: 20 },
    hospital: { type: String, default: "", maxlength: 120 },
    consentAt: { type: Date, required: true },

    status: { type: String, enum: STATUSES, required: true },
    open: { type: Boolean, required: true },
    // Urgent ones first, then by the day the blood is needed.
    priority: { type: Number, required: true },
    // When this step ends by itself: the time to answer, or the end of the hold.
    dueAt: { type: Date, default: null },
    // The next alert the job sends: staff again about an urgent request, or a reminder to collect.
    nextAlertAt: { type: Date, default: null },
    reminded: { type: Boolean, default: false },
    // Time limits as they were when the request was sent; later changes don't touch it.
    limits: { type: mongoose.Schema.Types.Mixed, required: true },

    openedAt: { type: Date, default: null },
    // Answer time left while the bank waits for information.
    answerMsLeft: { type: Number, default: null },
    questions: {
      type: [{ text: String, askedAt: Date, askedBy: String, answer: { type: String, default: "" }, answeredAt: { type: Date, default: null }, _id: false }],
      default: [],
    },

    holdId: { type: id, default: null },
    heldComponent: { type: String, default: "" },
    heldUnits: { type: Number, default: 0 },
    heldAt: { type: Date, default: null },
    holdUntil: { type: Date, default: null }, // the deadline people see; dueAt adds the extra time
    code: { type: String, default: "" }, // shown only to the person who asked

    collectedUnits: { type: Number, default: 0 },
    // How staff knew it was the right person: "code", or in their own words.
    collectedBy: { type: String, enum: ["", "code", "other"], default: "" },
    closedAt: { type: Date, default: null },
    closedReason: { type: String, default: "" },
    closedNote: { type: String, default: "", maxlength: 300 },

    // When the personal details were removed (services/bloodBank/privacy.js).
    erasedAt: { type: Date, default: null },

    history: {
      type: [{ type: { type: String }, status: String, at: Date, by: String, byId: id, byName: String, reason: String, note: String, units: Number, _id: false }],
      default: [],
    },
    revision: { type: Number, default: 0 },
  },
  { timestamps: true, autoIndex: false, autoCreate: false, minimize: false, collection: "blood_bank_requests" },
);

requestSchema.index({ number: 1 }, { unique: true });
requestSchema.index({ userId: 1, createdAt: -1, _id: -1 });
requestSchema.index({ userId: 1, branchId: 1, bloodGroup: 1, component: 1 }, { unique: true, partialFilterExpression: { open: true }, name: "one_open_request_per_blood" });
requestSchema.index({ branchId: 1, status: 1, priority: 1, neededOn: 1, createdAt: 1 });
requestSchema.index({ branchId: 1, open: 1, closedAt: -1 });
requestSchema.index({ branchId: 1, _id: 1 }); // the daily check
requestSchema.index({ organizationId: 1, createdAt: -1, _id: -1 }); // Admin monitoring
requestSchema.index({ dueAt: 1 }, { partialFilterExpression: { open: true } });
requestSchema.index({ nextAlertAt: 1 }, { partialFilterExpression: { open: true } });
requestSchema.index({ erasedAt: 1, closedAt: 1 });

module.exports = mongoose.model("BloodBankRequest", requestSchema);
Object.assign(module.exports, { WAITING, RESERVED, CLOSED, STATUSES, URGENCIES, ANY_COMPONENT });
