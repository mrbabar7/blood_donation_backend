const mongoose = require("mongoose");

// An invitation to join an organization's team (F4). The invitee must already have a
// verified account; they accept or decline in the app. Ownership never moves through an
// invitation (that is an ownership transfer, F2).
const INVITATION_STATUSES = ["pending", "accepted", "declined", "cancelled", "expired"];
const INVITABLE_ROLES = ["manager", "inventory_officer", "front_desk", "dispatcher", "driver", "coordinator", "reception"];

const invitationSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    targetUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    targetName: { type: String, default: "" },
    role: { type: String, enum: INVITABLE_ROLES, required: true },
    branchIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    // As in organizationMembershipModel.js.
    branchRoles: { type: [{ _id: false, branchId: { type: mongoose.Schema.Types.ObjectId, required: true }, role: { type: String, enum: INVITABLE_ROLES, required: true } }], default: [] },
    status: { type: String, enum: INVITATION_STATUSES, default: "pending" },
    invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    invitedByName: { type: String, default: "" },
    expiresAt: { type: Date, required: true },
    answeredAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// One open invitation per person per organization.
invitationSchema.index({ organizationId: 1, targetUserId: 1 }, { unique: true, partialFilterExpression: { status: "pending" } });
invitationSchema.index({ targetUserId: 1, status: 1 });

module.exports = mongoose.model("OrganizationInvitation", invitationSchema);
module.exports.INVITATION_STATUSES = INVITATION_STATUSES;
module.exports.INVITABLE_ROLES = INVITABLE_ROLES;
