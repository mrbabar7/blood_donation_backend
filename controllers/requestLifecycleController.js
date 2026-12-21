// HTTP layer of the new Request Lifecycle (engine "v2"). Thin: it passes the signed-in
// user and the body to services/requestLifecycle/service.js and returns its answer.
const mongoose = require("mongoose");
const { createRequestLifecycleService } = require("../services/requestLifecycle/service");

let service = null;
const svc = () => {
  if (!service) {
    const { createMongoRepo } = require("../services/requestLifecycle/repo");
    const inApp = require("../services/requestLifecycle/inApp");
    const { createPush } = require("../services/requestLifecycle/push");
    const { createSupportTickets } = require("../services/requestLifecycle/support");
    service = createRequestLifecycleService({ repo: createMongoRepo(), inApp, push: createPush(), support: createSupportTickets() });
  }
  return service;
};

const MESSAGES = {
  REQUEST_CHANGED: "This request has changed.",
  NOT_FOUND: "Request not found.",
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
};

const userIdOf = (req) => String(req.user.id || req.user._id);
const validId = (id) => mongoose.Types.ObjectId.isValid(String(id || ""));

function send(res, result) {
  if (result.ok) {
    const { ok, status, ...rest } = result;
    return res.status(status || 200).json({ success: true, ...rest });
  }
  const { ok, status, code, ...rest } = result;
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

// Tests replace the service.
// Step 8: Requests screens and the Home dock.
exports.listCards = handle(async (req) => svc().listCards({ userId: userIdOf(req), query: req.query || {} }));
exports.home = handle(async (req) => svc().home({ userId: userIdOf(req), role: req.query && req.query.role }));

// Step 9: Report a Problem (Support Inbox ticket linked to the card).
exports.reportProblem = handle(async (req) => {
  if (!validId(req.params.id)) return { ok: false, status: 404, code: "NOT_FOUND" };
  return svc().reportProblem({ userId: userIdOf(req), userName: req.user.name, cardId: req.params.id, body: req.body || {} });
});

/** Used by account deletion (RL-51). Exposed for the deletion controller. */
exports.closeAccountForUser = (userId) => svc().closeAccount({ userId: String(userId) });

exports.__setService = (s) => {
  service = s;
};
