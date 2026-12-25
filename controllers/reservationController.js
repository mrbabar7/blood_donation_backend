// Seeker side (F8): the rules live in services/organizations/reservations.js.
const reservations = require("../services/organizations/reservations");
const { sendError } = require("./organizationController");

// POST /reservations   { bankId, bloodGroup, units, neededBy?, note? }
exports.createReservation = async (req, res) => {
  try {
    const reservation = await reservations.create(req.user, req.body || {});
    res.status(201).json({ success: true, reservation });
  } catch (error) {
    sendError(res, error);
  }
};

// GET /reservations/mine — the requester's own reservations (Requests tab).
exports.myReservations = async (req, res) => {
  try {
    res.status(200).json({ success: true, reservations: await reservations.mine(req.user) });
  } catch (error) {
    sendError(res, error);
  }
};

// PUT /reservations/:id/cancel — the requester withdraws a waiting or held reservation.
exports.cancelReservation = async (req, res) => {
  try {
    res.status(200).json({ success: true, reservation: await reservations.cancelBySeeker(req.user, req.params.id) });
  } catch (error) {
    sendError(res, error);
  }
};
