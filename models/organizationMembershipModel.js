const mongoose = require("mongoose");

// Links one person account to one organization with a role. This is the only way a
// person can act for an organization. The applicant gets an Owner membership in
// "pending" status at submission; it becomes active only when Admin verifies the
// organization (F2). Staff invitations, more roles and revocation come in F4.
// owner: one per organization, full control. manager: runs the organization day to day.
// inventory_officer: blood stock. front_desk: reservations and requests. (F4)
// Blood banks: inventory_officer, front_desk. Ambulance services: dispatcher, driver.
const MEMBERSHIP_ROLES = ["owner", "manager", "inventory_officer", "front_desk", "dispatcher", "driver", "coordinator", "reception"];
const MEMBERSHIP_STATUSES = ["pending", "active", "revoked"];

const membershipSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    // Empty = every branch of the organization.
    branchIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    role: { type: String, enum: MEMBERSHIP_ROLES, required: true },
    // A different role at different branches (blood banks). Empty means `role` at every branch
    // above. When it is used, `branchIds` lists the same branches and `role` is the least of
    // the roles, so code that doesn't know this field can only give too little access.
    branchRoles: { type: [{ _id: false, branchId: { type: mongoose.Schema.Types.ObjectId, required: true }, role: { type: String, enum: MEMBERSHIP_ROLES, required: true } }], default: [] },
    status: { type: String, enum: MEMBERSHIP_STATUSES, default: "pending" },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, default: "" },
    // Ambulance drivers: their driving licence, checked by the owner or a manager (fleet.js).
    driver: {
      licenceNumber: { type: String, default: "" },
      licenceExpiry: { type: String, default: "" }, // YYYY-MM-DD
      checkedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
      checkedAt: { type: Date, default: null },
      onDuty: { type: Boolean, default: false },
      onDutySince: { type: Date, default: null },
      currentTripId: { type: mongoose.Schema.Types.ObjectId, default: null },
    },
  },
  { timestamps: true },
);

membershipSchema.index({ userId: 1, organizationId: 1 }, { unique: true });
membershipSchema.index({ organizationId: 1, status: 1 });

module.exports = mongoose.model("OrganizationMembership", membershipSchema);
module.exports.MEMBERSHIP_ROLES = MEMBERSHIP_ROLES;
module.exports.MEMBERSHIP_STATUSES = MEMBERSHIP_STATUSES;
