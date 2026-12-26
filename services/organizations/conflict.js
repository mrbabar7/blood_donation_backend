// Nobody at the platform decides about an organization they belong to. Admin accounts and
// app accounts are separate, so they are compared by email address. Someone who uses another
// address can't be recognised here.
const User = require("../../models/userMode");
const Membership = require("../../models/organizationMembershipModel");

/** Throws when the admin is one of `userIds`, or on the organization's team. */
async function requireNoConflict(admin, { organizationId = null, userIds = [] } = {}) {
  const email = String((admin && admin.email) || "").trim().toLowerCase();
  if (!email) return;
  const team = organizationId ? await Membership.find({ organizationId, status: { $in: ["active", "pending"] } }).select("userId").lean() : [];
  const people = await User.find({ _id: { $in: [...userIds, ...team.map((m) => m.userId)].filter(Boolean) } }).select("email").lean();
  if (people.some((u) => String(u.email || "").trim().toLowerCase() === email)) {
    const { ApplicationError } = require("./applications");
    throw new ApplicationError(403, "CONFLICT_OF_INTEREST", "You belong to this organization, so a colleague has to decide about it.");
  }
}

module.exports = { requireNoConflict };
