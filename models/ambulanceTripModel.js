const mongoose = require("mongoose");

// An emergency ambulance request from a donor or seeker to one station (branch) of a
// verified ambulance service, and the trip that follows:
//   requested -> assigned (vehicle and driver) -> en_route -> at_pickup -> transporting -> completed
//   requested -> declined | expired (no answer in time)
//   any open status before transporting -> cancelled (requester or staff)
// The driver's last position is kept only while the ambulance is on its way or carrying
// the patient, and is removed when the trip ends.
const STATUSES = ["requested", "assigned", "en_route", "at_pickup", "transporting", "completed", "declined", "cancelled", "expired"];
const OPEN_STATUSES = ["requested", "assigned", "en_route", "at_pickup", "transporting"];
const TRACKED_STATUSES = ["en_route", "at_pickup", "transporting"];
const CONDITIONS = ["accident", "breathing", "cardiac", "stroke", "pregnancy", "unconscious", "bleeding", "transfer", "other"];
const NEEDS = ["any", "bls", "als", "patient_transport"];

const point = {
  lat: { type: Number, min: -90, max: 90, default: null },
  lng: { type: Number, min: -180, max: 180, default: null },
};

const tripSchema = new mongoose.Schema(
  {
    requesterId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    requesterName: { type: String, default: "" },
    contactPhone: { type: String, required: true, maxlength: 20 },
    patientName: { type: String, default: "", maxlength: 60 },
    condition: { type: String, enum: CONDITIONS, required: true },
    note: { type: String, default: "", maxlength: 300 },
    need: { type: String, enum: NEEDS, default: "any" },
    pickup: { ...point, address: { type: String, required: true, maxlength: 200 } },
    destination: { ...point, address: { type: String, default: "", maxlength: 200 } },

    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "OrganizationBranch", required: true },
    listingId: { type: mongoose.Schema.Types.ObjectId, ref: "Ambulance", required: true },
    serviceName: { type: String, required: true },

    status: { type: String, enum: STATUSES, default: "requested" },
    // True while the status is open. Kept apart so the "one open request" index works on
    // every MongoDB version.
    open: { type: Boolean, default: true },
    vehicleId: { type: mongoose.Schema.Types.ObjectId, default: null },
    vehicle: { plate: { type: String, default: "" }, kind: { type: String, default: "" } },
    driverUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    driverName: { type: String, default: "" },
    etaMinutes: { type: Number, default: null, min: 1, max: 240 },
    answeredAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    declineReason: { type: String, default: "" },
    cancelReason: { type: String, default: "" },
    cancelledBy: { type: String, enum: ["", "requester", "staff", "system"], default: "" },
    staffNote: { type: String, default: "", maxlength: 300 },

    track: { ...point, at: { type: Date, default: null } },

    history: {
      type: [
        {
          status: String,
          at: Date,
          by: { type: String, enum: ["requester", "staff", "driver", "system"] },
          byName: { type: String, default: "" },
          note: { type: String, default: "" },
          _id: false,
        },
      ],
      default: [],
    },
    revision: { type: Number, default: 0 },
  },
  { timestamps: true },
);

tripSchema.index({ requesterId: 1, createdAt: -1 });
tripSchema.index({ organizationId: 1, branchId: 1, status: 1, createdAt: -1 });
tripSchema.index({ driverUserId: 1, status: 1 });
tripSchema.index({ status: 1, createdAt: 1 });
// One open emergency request per person at a time.
tripSchema.index({ requesterId: 1 }, { unique: true, partialFilterExpression: { open: true } });

module.exports = mongoose.model("AmbulanceTrip", tripSchema);
module.exports.STATUSES = STATUSES;
module.exports.OPEN_STATUSES = OPEN_STATUSES;
module.exports.TRACKED_STATUSES = TRACKED_STATUSES;
module.exports.CONDITIONS = CONDITIONS;
module.exports.NEEDS = NEEDS;
