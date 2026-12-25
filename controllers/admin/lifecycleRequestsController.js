// Admin monitoring of the Request Lifecycle. Read-only:
// the Requests page (method, exact status names, stage, PKT deadline, Needs
// Attention filter), request detail with the parent request, its Units, every
// card on the Unit and the full RequestEvent timeline, and dashboard counters.
// Requests made before the lifecycle are listed under the "earlier" filter.
const mongoose = require("mongoose");
const { DonationRequest, Donor } = require("../../models/formModel");
const BloodRequest = require("../../models/bloodRequestModel");
const RequestUnit = require("../../models/requestUnitModel");
const RequestEvent = require("../../models/requestEventModel");
const AdminCase = require("../../models/adminCaseModel");
const { ADMIN_FILTERS, FILTER_NAMES, adminFilter, adminRow, timeline, earlierTimeline, counters } = require("../../services/requestLifecycle/adminView");

const donorsById = async (ids) => {
  const list = await Donor.find({ _id: { $in: [...new Set(ids.map(String))] } }).select("fullName").lean();
  return new Map(list.map((d) => [String(d._id), d]));
};

// GET /admin/v2/requests?filter=all|open|needs_attention|on_hold|ended|<stage>|<final>&method=simple&page&limit
exports.listV2Requests = async (req, res) => {
  try {
    const filterKey = ADMIN_FILTERS.includes(req.query.filter) ? req.query.filter : "all";
    const method = ["simple", "streak", "appointment"].includes(req.query.method) ? req.query.method : undefined;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 20), 100);
    const filter = adminFilter(filterKey, { method });
    // Needs Attention first (oldest case first), then newest.
    const sort = filterKey === "needs_attention" ? { "lc.needsAttentionAt": 1 } : { createdAt: -1 };
    const [cards, total] = await Promise.all([
      DonationRequest.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean(),
      DonationRequest.countDocuments(filter),
    ]);
    const donors = await donorsById(cards.map((c) => c.donorId));
    res.status(200).json({
      success: true,
      filter: filterKey,
      filters: ADMIN_FILTERS,
      filterNames: FILTER_NAMES,
      requests: cards.map((c) => adminRow(c, donors.get(String(c.donorId)))),
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit) || 1, total },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/v2/requests/:id — the card, its parent request, Units, sibling cards and timeline.
exports.getV2RequestDetail = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) return res.status(404).json({ success: false, message: "Request not found." });
    const card = await DonationRequest.findById(req.params.id).lean();
    if (!card) return res.status(404).json({ success: false, message: "Request not found." });
    if (card.engine !== "v2") {
      const row = adminRow(card, (await donorsById([card.donorId])).get(String(card.donorId)));
      const steps = earlierTimeline(card);
      return res.status(200).json({ success: true, request: row, case: null, parent: null, campaign: null, appointment: null, units: [], cards: [{ ...row, timeline: steps }], timeline: steps });
    }
    const lc = card.lc || {};
    const [parent, units, siblings] = await Promise.all([
      lc.parentRequestId ? BloodRequest.findById(lc.parentRequestId).lean() : null,
      lc.parentRequestId ? RequestUnit.find({ requestId: lc.parentRequestId }).sort({ index: 1 }).lean() : [],
      lc.parentRequestId ? DonationRequest.find({ engine: "v2", "lc.parentRequestId": lc.parentRequestId }).sort({ createdAt: 1 }).lean() : [card],
    ]);
    const donors = await donorsById(siblings.map((c) => c.donorId));
    const adminCase = await AdminCase.findOne({ cardId: card._id }).select("_id status").lean();
    const events = await RequestEvent.find({ requestId: { $in: siblings.map((c) => c._id) } }).sort({ at: 1 }).limit(2000).lean();
    // Streak: the Parent Campaign's own events (CD, decision, extensions, Adjust Units, final)
    const campaignEvents = parent && parent.campaign ? await RequestEvent.find({ requestId: parent._id }).sort({ at: 1 }).limit(500).lean() : [];
    const c = parent && parent.campaign;
    const byCard = new Map(siblings.map((c) => [String(c._id), []]));
    for (const e of events) (byCard.get(String(e.requestId)) || []).push(e);
    res.status(200).json({
      success: true,
      request: adminRow(card, donors.get(String(card.donorId))),
      case: adminCase ? { id: String(adminCase._id), status: adminCase.status } : null,
      parent: parent
        ? { id: String(parent._id), method: parent.method, bloodGroup: parent.bloodGroup, notes: parent.notes || "", status: parent.status || null, createdAt: parent.createdAt, unitsTotal: parent.unitsTotal || 1 }
        : null,
      campaign: c
        ? {
            status: c.status,
            cd: c.unlimited ? null : c.cd,
            unlimited: !!c.unlimited,
            decisionDueAt: c.status === "awaiting_decision" ? c.decisionDueAt : null,
            endedAt: c.endedAt || null,
            endedBy: c.endedBy || null,
            finalAt: c.finalAt || null,
            completedUnits: c.completedUnits || 0,
            timeline: timeline(campaignEvents),
          }
        : null,
      // Appointment (FD 10): the date and its fixed PKT times
      appointment:
        parent && parent.appointment
          ? { date: parent.appointment.date, cutoff: parent.appointment.cutoff, chooseOpensAt: parent.appointment.chooseOpensAt, dateEnd: parent.appointment.dateEnd, multiUnit: (parent.unitsTotal || 1) > 1 }
          : null,
      units: units.map((u) => ({ id: String(u._id), index: u.index, state: u.state, committedCardId: u.committedCardId ? String(u.committedCardId) : null, attempts: (u.attemptCardIds || []).length, filledAt: u.filledAt || null, removedAt: u.removedAt || null, offerUntil: u.offerUntil || null })),
      cards: siblings.map((c) => ({ ...adminRow(c, donors.get(String(c.donorId))), timeline: timeline(byCard.get(String(c._id)) || []) })),
      timeline: timeline(byCard.get(String(card._id)) || []),
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /admin/v2/counters — open by stage, On Hold, Needs Attention, ended by exact status.
exports.getV2Counters = async (req, res) => {
  try {
    const since = new Date(Date.now() - 30 * 86400000);
    const rows = await DonationRequest.find({ engine: "v2", $or: [{ "lc.final.status": null }, { "lc.final.at": { $gte: since } }] })
      .select("lc seekerId donorId createdAt updatedAt")
      .limit(20000)
      .lean();
    res.status(200).json({ success: true, endedWindowDays: 30, ...counters(rows.map((c) => adminRow(c))) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
