// Where a person works: the branches of each organization they belong to, with their role
// there, whether the branch is paused, and how many blood requests wait for an answer.
const Branch = require("../../models/organizationBranchModel");
const BloodRequest = require("../../models/bloodBankRequestModel");
const members = require("./members");
const { pausedBy } = require("./branchPause");

/** Map of organization id to its branches, for a list from members.membershipsOf. */
async function branchesFor(list) {
  const rows = await Branch.find({ organizationId: { $in: list.map(({ org }) => org._id) }, status: "active" })
    .select("organizationId name isMain address.city pauses licence.number licence.expiryDate")
    .sort({ isMain: -1, createdAt: 1 })
    .lean();
  const mine = list.map(({ membership, org }) => ({
    org,
    membership,
    branches: rows.filter((b) => String(b.organizationId) === String(org._id)),
  }));
  const seesRequests = (x, b) => x.org.type === "bloodbank" && members.can(x.membership, "reservations.view", { branchId: b._id });
  const asked = mine.flatMap((x) => x.branches.filter((b) => seesRequests(x, b)).map((b) => b._id));
  const waiting = asked.length
    ? await BloodRequest.aggregate([{ $match: { branchId: { $in: asked }, status: { $in: ["sent", "checking"] } } }, { $group: { _id: "$branchId", n: { $sum: 1 } } }])
    : [];
  const waitingAt = new Map(waiting.map((w) => [String(w._id), w.n]));
  return new Map(
    mine.map((x) => [
      String(x.org._id),
      {
        main: x.branches.find((b) => b.isMain) || null,
        mine: x.branches
          .filter((b) => members.coversBranch(x.membership, b._id))
          .map((b) => ({
            id: String(b._id),
            name: b.name,
            city: (b.address && b.address.city) || "",
            isMain: !!b.isMain,
            role: members.roleAt(x.membership, b._id),
            pausedBy: pausedBy(b),
            // Null when their role doesn't include requests.
            waiting: seesRequests(x, b) ? waitingAt.get(String(b._id)) || 0 : null,
          })),
      },
    ]),
  );
}

module.exports = { branchesFor };
