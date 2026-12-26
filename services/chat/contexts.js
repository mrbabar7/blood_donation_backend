// What a service conversation is about, and who may take part.
//
// Each kind of context (a blood reservation, an ambulance trip, a hospital request) has
// an adapter that loads it and says:
//   - which person it belongs to and which organization and branch serve it,
//   - which permission lets staff read it and which lets them reply (the same
//     permissions that govern the context itself: reservations, dispatch, intake),
//   - whether it is still open, when it ended, and its history (shown in the chat as
//     status lines, so the conversation always tells the real lifecycle),
//   - a short summary for the conversation header.
// Access is worked out on every call; nothing about staff access is stored.
const mongoose = require("mongoose");

const HOUR = 3600 * 1000;
/** After a context ends, both sides can still write for this long (follow-up questions). */
const FOLLOW_UP_HOURS = 48;

const isId = (x) => mongoose.isValidObjectId(x);
const lastAt = (history, statuses) => {
  const h = (history || []).filter((x) => statuses.includes(x.status));
  return h.length ? h[h.length - 1].at : null;
};

const ADAPTERS = {
  bloodbank_reservation: {
    orgType: "bloodbank",
    readPerm: "reservations.view",
    writePerm: "reservations.manage",
    async load(refId) {
      const Reservation = require("../../models/reservationModel");
      const r = await Reservation.findById(refId).lean();
      if (!r || !r.organizationId || !r.branchId) return null;
      const open = Reservation.OPEN_STATUSES.includes(r.status);
      return {
        userId: r.userId,
        organizationId: r.organizationId,
        branchId: r.branchId,
        status: r.status,
        open,
        endedAt: open ? null : lastAt(r.history, [r.status]) || r.updatedAt,
        history: (r.history || []).map((h) => ({ status: h.status, at: h.at, by: h.by || "" })),
        title: `${r.bloodGroup} blood, ${r.units} unit${r.units === 1 ? "" : "s"}`,
        summary: {
          bloodGroup: r.bloodGroup,
          units: r.units,
          neededBy: r.neededBy || "",
          holdUntil: r.holdUntil,
          declineReason: r.declineReason || "",
        },
        userPath: `/reservations`,
        staffPath: (orgId) => `/organization/reservations/${orgId}?id=${r._id}`,
      };
    },
  },
  // The new Blood Bank (services/bloodBank). Only staff who answer requests take part: a
  // stock officer may see what blood is needed, but not who asked or what they write.
  bloodbank_request: {
    orgType: "bloodbank",
    readPerm: "reservations.manage",
    writePerm: "reservations.manage",
    async load(refId) {
      if (!require("../bloodBank/switch").isOn()) return null;
      const Request = require("../../models/bloodBankRequestModel");
      const r = await Request.findById(refId).lean();
      if (!r) return null;
      // One line per new status; other steps don't change what the conversation is about.
      const steps = r.history.filter((x, i) => i === 0 || x.status !== r.history[i - 1].status);
      return {
        userId: r.userId,
        organizationId: r.organizationId,
        branchId: r.branchId,
        status: r.status,
        open: r.open,
        endedAt: r.closedAt,
        history: steps.map((x) => ({ status: x.status, at: x.at, by: x.by })),
        title: `${r.bloodGroup} blood, ${r.units} unit${r.units === 1 ? "" : "s"}`,
        summary: {
          number: r.number, bloodGroup: r.bloodGroup, component: r.heldComponent || r.component, units: r.units, heldUnits: r.heldUnits,
          urgency: r.urgency, neededBy: r.neededOn, holdUntil: r.holdUntil, closedReason: r.closedReason,
        },
        userPath: `/blood-request/${r._id}`,
        staffPath: (orgId) => `/organization/blood-requests/${orgId}?id=${r._id}&branchId=${r.branchId}`,
      };
    },
  },
  ambulance_trip: {
    orgType: "ambulance",
    readPerm: "dispatch.view",
    writePerm: "dispatch.manage",
    async load(refId) {
      const Trip = require("../../models/ambulanceTripModel");
      const r = await Trip.findById(refId).lean();
      if (!r) return null;
      return {
        userId: r.requesterId,
        organizationId: r.organizationId,
        branchId: r.branchId,
        status: r.status,
        open: !!r.open,
        endedAt: r.open ? null : r.endedAt || r.updatedAt,
        driverUserId: r.driverUserId || null,
        history: (r.history || []).map((h) => ({ status: h.status, at: h.at, by: h.by || "" })),
        title: "Ambulance request",
        summary: {
          condition: r.condition,
          vehicle: r.vehicle && r.vehicle.plate ? r.vehicle.plate : "",
          driverName: r.driverName || "",
          etaMinutes: r.etaMinutes,
          declineReason: r.declineReason || "",
        },
        userPath: `/ambulance-trip/${r._id}`,
        staffPath: (orgId) => `/organization/dispatch/${orgId}?id=${r._id}`,
      };
    },
  },
  hospital_request: {
    orgType: "hospital",
    readPerm: "intake.view",
    writePerm: "intake.manage",
    async load(refId) {
      const CareRequest = require("../../models/hospitalCareRequestModel");
      const r = await CareRequest.findById(refId).lean();
      if (!r) return null;
      return {
        userId: r.requesterId,
        organizationId: r.organizationId,
        branchId: r.branchId,
        status: r.status,
        open: !!r.open,
        endedAt: r.open ? null : r.endedAt || r.updatedAt,
        history: (r.history || []).map((h) => ({ status: h.status, at: h.at, by: h.by || "" })),
        title: r.serviceName,
        summary: {
          serviceKey: r.serviceKey,
          serviceName: r.serviceName,
          departmentName: r.departmentName,
          mode: r.mode,
          scheduledAt: r.scheduledAt,
          holdUntil: r.holdUntil,
          declineReason: r.declineReason || "",
        },
        userPath: `/hospital-request/${r._id}`,
        staffPath: (orgId) => `/organization/care-requests/${orgId}?id=${r._id}`,
      };
    },
  },
};

/** The context with its organization and branch, or null when it doesn't exist. */
async function loadContext(kind, refId) {
  const a = ADAPTERS[kind];
  if (!a || !isId(refId)) return null;
  const c = await a.load(refId);
  if (!c) return null;
  const Organization = require("../../models/organizationModel");
  const Branch = require("../../models/organizationBranchModel");
  const [org, branch] = await Promise.all([
    Organization.findById(c.organizationId).select("type status legalName tradingName").lean(),
    Branch.findById(c.branchId).select("name phone address.city location").lean(),
  ]);
  if (!org || org.type !== a.orgType || !["verified", "suspended"].includes(org.status)) return null;
  return {
    ...c,
    kind,
    refId,
    orgType: a.orgType,
    readPerm: a.readPerm,
    writePerm: a.writePerm,
    org,
    branch: branch || { name: "", phone: "", address: { city: "" } },
  };
}

/** True while both sides may still write: open, or ended within the follow-up window. */
function inWritableWindow(ctx, now = Date.now()) {
  if (ctx.open) return true;
  if (!ctx.endedAt) return false;
  return now - new Date(ctx.endedAt).getTime() < FOLLOW_UP_HOURS * HOUR;
}

module.exports = { ADAPTERS, KINDS: Object.keys(ADAPTERS), FOLLOW_UP_HOURS, loadContext, inWritableWindow };
