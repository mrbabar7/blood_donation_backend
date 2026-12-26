// HTTP layer of the new Request Lifecycle (engine "v2"). Thin: it passes the signed-in
// user and the body to services/requestLifecycle/service.js and returns its answer.
const mongoose = require("mongoose");
const { createRequestLifecycleService } = require("../services/requestLifecycle/service");
const { LIMIT } = require("../services/requestLifecycle/sendLimit");

let service = null;
const svc = () => {
  if (!service) {
    const { createMongoRepo } = require("../services/requestLifecycle/repo");
    const inApp = require("../services/requestLifecycle/inApp");
    const { createPush } = require("../services/requestLifecycle/push");
    const { createSupportTickets } = require("../services/requestLifecycle/support");
    const { createCloudinaryEvidenceStorage } = require("../services/requestLifecycle/evidenceStorage");
    service = createRequestLifecycleService({
      repo: createMongoRepo(),
      inApp,
      push: createPush(),
      support: createSupportTickets(),
      storage: createCloudinaryEvidenceStorage(),
      onDonorChange: require("../services/availabilityAlerts").recheckDonorAlerts,
    });
  }
  return service;
};

const MESSAGES = {
  REQUEST_CHANGED: "This request has changed.",
  NOT_FOUND: "Request not found.",
  REQUEST_STILL_ACTIVE: "An active request can't be hidden. It must end first.",
  INVALID_RATING: "Choose 1 to 5 stars.",
  NOT_COMPLETED: "You can rate the donor once the donation is completed.",
  ALREADY_RATED: "You already rated this donation.",
  ALREADY_REQUESTED: "You already have an active request with this donor.",
  REJECTION_BLOCK: "This donor can't receive a request from you right now.",
  DONOR_COMMITTED: "This donor is committed to another donation.",
  DONOR_UNAVAILABLE: "This donor is not available for requests.",
  DONOR_RESTING: "This donor is not eligible yet.",
  ADDRESS_REQUIRED: "Please add an address for this request.",
  UNIT_CLOSED: "This unit is already filled.",
  REPORT_NOT_AVAILABLE: "You can report a problem once the request is accepted.",
  TEXT_REQUIRED: "Please describe the problem.",
  TEXT_TOO_LONG: "Please keep the description under 2000 characters.",
  STATEMENT_GIVEN: "Your statement was already recorded. Statements can't be edited.",
  SEEKER_RESTRICTED: "Your account is restricted for 7 days. You can hold one active request until then.",
  DONOR_RESTRICTED: "This donor can't receive requests right now.",
  NO_CASE: "There is no Admin review for this request.",
  EVIDENCE_CLOSED: "Files can be added only while an Admin is reviewing or with your appeal.",
  EVIDENCE_LIMIT: "You can add up to 5 files.",
  FILE_REQUIRED: "Please choose a file.",
  NOT_APPEALABLE: "This outcome can't be appealed.",
  APPEAL_GIVEN: "You already sent an appeal. It can't be edited.",
  APPEAL_WINDOW_ENDED: "The 7 days to appeal have ended.",
  REASON_REQUIRED: "Please write the reason for your appeal.",
  RESTRICTION_ENDED: "This restriction has ended.",
  INVALID_UNITS: "A Streak has 2 to 20 units.",
  INVALID_CAMPAIGN_DATE: "Choose a date that ends at least 24 hours from now.",
  TOO_MANY_DONORS: "Choose at most one donor per unit.",
  NO_DONOR_AVAILABLE: "None of these donors can take a request right now.",
  CAMPAIGN_DECISION_PENDING: "Decide about the campaign deadline first.",
  CAMPAIGN_NOT_ACTIVE: "This campaign has ended.",
  CAMPAIGN_UNLIMITED: "This campaign is already Unlimited.",
  INVALID_EXTENSION: "Extend by 1, 2 or 3 days.",
  ADJUST_NEEDS_12H: "Adding units needs at least 12 hours before the Campaign Deadline. Extend first.",
  UNIT_NOT_REMOVABLE: "Units with a committed or completed donor can't be removed.",
  INVALID_ADJUSTMENT: "Add units or choose units to remove.",
  UNIT_HAS_CARD: "This unit already has a donor card.",
  METHOD_NOT_AVAILABLE: "This request method is not available yet.",
  INVALID_APPOINTMENT_DATE: "Choose a valid appointment date.",
  APPOINTMENT_TOO_SOON: "An appointment must be created at least 6 hours before its date starts (00:00 PKT). Send a Simple Request instead.",
  APPOINTMENT_ACCEPTED: "A donor has accepted, so the date can't change. Cancel and create a new request instead.",
  CHOOSE_NOT_OPEN: "Choose opens 48 hours before the appointment date.",
  CHOOSE_CLOSED: "Choosing closed when the appointment date started.",
  SEND_LIMIT_REACHED: `You can contact up to ${LIMIT} donors per hour. Nothing was sent.`,
  UNIT_REQUIRED: "Choose the unit for this donor.",
};

const userIdOf = (req) => String(req.user.id || req.user._id);
const validId = (id) => mongoose.Types.ObjectId.isValid(String(id || ""));

function send(res, result) {
  if (result.ok) {
    const { ok, status, ...rest } = result;
    return res.status(status || 200).json({ success: true, ...rest });
  }
  const { ok, status, code, ...rest } = result;
  const again = rest.sendLimit && rest.sendLimit.availableAt;
  if (again) res.set("Retry-After", String(Math.max(1, Math.ceil((new Date(again).getTime() - Date.now()) / 1000))));
  return res.status(status || 400).json({ success: false, code, message: MESSAGES[code] || code, ...rest });
}

const handle = (fn) => async (req, res) => {
  try {
    return send(res, await fn(req));
  } catch (e) {
    console.error("[lifecycle v2]", e && e.message);
    return res.status(500).json({ success: false, code: "SERVER_ERROR", message: "Something went wrong." });
  }
};

exports.createRequest = handle(async (req) => {
  if (req.body && req.body.donorId && !validId(req.body.donorId)) return { ok: false, status: 404, code: "DONOR_NOT_FOUND" };
  return svc().createSimpleRequest({ seekerUserId: userIdOf(req), body: req.body || {} });
});

exports.editRequest = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().editRequest({ seekerUserId: userIdOf(req), requestId: req.params.id, body: req.body || {} });
});

exports.getCard = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().getCard({ userId: userIdOf(req), cardId: req.params.id });
});

exports.hideFromMyList = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().hideFromMyList({ userId: userIdOf(req), cardId: req.params.id });
});

exports.rateDonor = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().rateDonor({ userId: userIdOf(req), cardId: req.params.id, stars: Number((req.body || {}).stars) });
});

exports.act = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().act({ userId: userIdOf(req), cardId: req.params.id, action: req.params.action, body: req.body || {} });
});

exports.addDonor = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  if (req.body && req.body.donorId && !validId(req.body.donorId)) return { ok: false, status: 404, code: "DONOR_NOT_FOUND" };
  return svc().addDonor({ seekerUserId: userIdOf(req), requestId: req.params.id, body: req.body || {} });
});

exports.releaseAll = handle(async (req) => svc().releaseAll({ userId: userIdOf(req), body: req.body || {} }));

// Streak Parent Campaign (FD 11)
exports.getCampaign = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().getCampaign({ userId: userIdOf(req), requestId: req.params.id });
});
exports.campaignAction = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  const body = req.body || {};
  if (Array.isArray(body.remove) && body.remove.some((x) => !validId(x))) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().campaignAction({ userId: userIdOf(req), requestId: req.params.id, action: req.params.action, body });
});
exports.findAnotherDonor = handle(async (req) => {
  if (!validId(req.params.id) || !validId(req.params.unitId)) return { ok: false, status: 404, code: "NOT_FOUND" };
  if (req.body && req.body.donorId && !validId(req.body.donorId)) return { ok: false, status: 404, code: "DONOR_NOT_FOUND" };
  return svc().findAnotherDonor({ seekerUserId: userIdOf(req), requestId: req.params.id, unitId: req.params.unitId, body: req.body || {} });
});
exports.suggestDonors = handle(async (req) => {
  const q = req.query || {};
  if ([q.requestId, q.addressId].some((id) => id && !validId(id))) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().suggestDonors({ seekerUserId: userIdOf(req), query: q });
});

// Appointment Request (FD 10)
exports.getAppointment = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().getAppointment({ userId: userIdOf(req), requestId: req.params.id });
});
exports.changeAppointmentDate = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().changeAppointmentDate({ userId: userIdOf(req), requestId: req.params.id, body: req.body || {} });
});
exports.findAppointmentDonor = handle(async (req) => {
  if (!validId(req.params.id) || !validId(req.params.unitId)) return { ok: false, status: 404, code: "NOT_FOUND" };
  if (req.body && req.body.donorId && !validId(req.body.donorId)) return { ok: false, status: 404, code: "DONOR_NOT_FOUND" };
  return svc().findAppointmentDonor({ seekerUserId: userIdOf(req), requestId: req.params.id, unitId: req.params.unitId, body: req.body || {} });
});

// Donor contact limit: 100 donors per user per hour.
exports.getSendLimit = handle(async (req) => svc().getSendLimit({ userId: userIdOf(req), donors: req.query && req.query.donors }));

// Requests screens and the Home dock.
exports.listCards = handle(async (req) => svc().listCards({ userId: userIdOf(req), query: req.query || {} }));
exports.home = handle(async (req) => svc().home({ userId: userIdOf(req), role: req.query && req.query.role }));

// Report a Problem (Support Inbox ticket linked to the card).
exports.reportProblem = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().reportProblem({ userId: userIdOf(req), userName: req.user.name, cardId: req.params.id, body: req.body || {} });
});

// Needs Attention evidence, appeals and restrictions (FD 13; G.7, G.8).
exports.addEvidence = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().addPartyEvidence({ userId: userIdOf(req), cardId: req.params.id, file: req.file, note: req.body && req.body.note });
});
exports.appeal = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().appealOutcome({ userId: userIdOf(req), cardId: req.params.id, body: req.body || {} });
});
exports.myRestrictions = handle(async (req) => svc().myRestrictions({ userId: userIdOf(req) }));
exports.appealRestriction = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().appealRestriction({ userId: userIdOf(req), restrictionId: req.params.id, body: req.body || {} });
});

/** The same service instance for the Admin case pages. */
exports.lifecycleService = () => svc();
exports.sendResult = send;

/** Used wherever an account or a donor profile is deleted (RL-51), before the deletion. */
exports.closeAccountForUser = (userId, { donorOnly = false } = {}) => svc().closeAccount({ userId: String(userId), donorOnly });

exports.__setService = (s) => {
  service = s;
};
