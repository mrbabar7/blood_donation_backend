const BankReservation = require("../models/reservationModel");
const BloodBank = require("../models/bankModel");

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

// GET /reservations/incoming — reservations for banks I own. Kept for older app versions
// of the retired owner screen (F10); staff now use the organization workspace.
exports.incomingReservations = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const banks = await BloodBank.find({ user: userId }).select("_id").lean();
    const reservations = await BankReservation.find({ bankId: { $in: banks.map((b) => b._id) } })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.status(200).json({ success: true, reservations });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load reservations." });
  }
};

// PUT /reservations/:id/respond   { action: "confirm" | "decline" }
// Kept for older app versions of the retired owner screen (F10). Answers go through the
// same workspace rules as staff use (services/organizations/reservations.js).
exports.respondToReservation = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const action = req.body.action;
    if (!["confirm", "decline"].includes(action)) return res.status(400).json({ success: false, message: "Invalid action." });
    const r = await BankReservation.findById(req.params.id).select("bankId").lean();
    if (!r) return res.status(404).json({ success: false, message: "Reservation not found." });
    const bank = await BloodBank.findOne({ _id: r.bankId, user: userId }).select("organizationId").lean();
    if (!bank) return res.status(403).json({ success: false, message: "You don't manage this blood bank." });
    if (!bank.organizationId) {
      return res.status(403).json({ success: false, code: "BANK_NOT_VERIFIED", message: "Only a verified blood bank answers reservations. Register it under Other Services." });
    }
    const out =
      action === "confirm"
        ? await reservations.confirm(req.user, bank.organizationId, r._id, { confirmAnyway: true })
        : await reservations.decline(req.user, bank.organizationId, r._id, { reason: "no_stock" });
    res.status(200).json({ success: true, reservation: { ...out.reservation, _id: out.reservation.id } });
  } catch (error) {
    sendError(res, error);
  }
};
