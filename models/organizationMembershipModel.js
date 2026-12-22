const mongoose = require("mongoose");

// Links one person account to one organization with a role. This is the only way a
// person can act for an organization. The applicant gets an Owner membership in
// "pending" status at submission; it becomes active only when Admin verifies the
// organization (F2). Staff invitations, more roles and revocation come in F4.
// owner: one per organization, full control. manager: runs the organization day to day.
// inventory_officer: blood stock. front_desk: reservations and requests. (F4)
const MEMBERSHIP_ROLES = ["owner", "manager", "inventory_officer", "front_desk"];
const MEMBERSHIP_STATUSES = ["pending", "active", "revoked"];

const membershipSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    // Empty = every branch of the organization.
    branchIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    role: { type: String, enum: MEMBERSHIP_ROLES, required: true },
    status: { type: String, enum: MEMBERSHIP_STATUSES, default: "pending" },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, default: "" },
  },
  { timestamps: true },
);

membershipSchema.index({ userId: 1, organizationId: 1 }, { unique: true });
membershipSchema.index({ organizationId: 1, status: 1 });

module.exports = mongoose.model("OrganizationMembership", membershipSchema);
module.exports.MEMBERSHIP_ROLES = MEMBERSHIP_ROLES;
module.exports.MEMBERSHIP_STATUSES = MEMBERSHIP_STATUSES;
