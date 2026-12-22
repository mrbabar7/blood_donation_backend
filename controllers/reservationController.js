const BankReservation = require("../models/reservationModel");
const BloodBank = require("../models/bankModel");
const userModel = require("../models/userMode");
const { createNotification } = require("./notificationController");
const { isBlockedBetween } = require("../utils/blocks");
const { isPublicBloodBank } = require("../services/organizations/listing");
const activity = require("../services/organizations/activity");

const GROUPS = ["O+", "O-", "A+", "A-", "B+", "B-", "AB+", "AB-"];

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

// GET /reservations/incoming — reservations for banks I own.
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
exports.respondToReservation = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const action = req.body.action;
    if (!["confirm", "decline"].includes(action)) return res.status(400).json({ success: false, message: "Invalid action." });
    const r = await BankReservation.findById(req.params.id);
    if (!r) return res.status(404).json({ success: false, message: "Reservation not found." });
    const bank = await BloodBank.findOne({ _id: r.bankId, user: userId }).select("_id name organizationId branchId isVerified isSuspended");
    if (!bank) return res.status(403).json({ success: false, message: "You don't manage this blood bank." });
    // Verified blood banks answer through their workspace, where staff roles apply; the old
    // owner screen keeps working for the owner through the same rules.
    if (bank.organizationId) {
      try {
        const out =
          action === "confirm"
            ? await reservations.confirm(req.user, bank.organizationId, r._id, { confirmAnyway: true })
            : await reservations.decline(req.user, bank.organizationId, r._id, { reason: "no_stock" });
        return res.status(200).json({ success: true, reservation: { ...out.reservation, _id: out.reservation.id } });
      } catch (err) {
        return sendError(res, err);
      }
    }
    if (r.status !== "pending") return res.status(400).json({ success: false, message: "This reservation was already answered." });
    // Only a verified, active blood bank confirms reservations (F2). It can still decline.
    if (action === "confirm" && !isPublicBloodBank(bank)) {
      return res.status(403).json({ success: false, code: "BANK_NOT_VERIFIED", message: "Only a verified, active blood bank can confirm reservations." });
    }

    r.status = action === "confirm" ? "confirmed" : "declined";
    r.respondedAt = new Date();
    await r.save();
    if (bank.organizationId) {
      await activity.record({
        organizationId: bank.organizationId,
        branchId: bank.branchId,
        type: action === "confirm" ? "reservation_confirmed" : "reservation_declined",
        actor: { _id: userId, name: req.user.name },
        data: { reservationId: String(r._id), bloodGroup: r.bloodGroup, units: r.units },
      });
    }

    await createNotification({
      userId: r.userId,
      title: action === "confirm" ? "Reservation confirmed" : "Reservation declined",
      message:
        action === "confirm"
          ? `${r.bankName} confirmed your ${r.bloodGroup} reservation (${r.units} unit${r.units > 1 ? "s" : ""}).`
          : `${r.bankName} couldn't hold ${r.bloodGroup} for you. Try another blood bank.`,
      link: "/(tabs)/requests",
      category: "status",
      type: "reservation_update",
      role: "seeker",
      requestType: "reservation",
      requestId: r._id,
    });
    res.status(200).json({ success: true, reservation: r });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to answer reservation." });
  }
};
