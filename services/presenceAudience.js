// Who may see a person's online status: only the people they have a donor and seeker
// conversation with (a blood request whose chat is still readable), and their own other
// devices. This replaces a platform-wide broadcast that let any signed-in user watch
// everyone's online status (security report: "presence broadcast").
// Service conversations with organizations show no personal online status at all.
const { CHAT_READABLE_STATUSES } = require("./donationLifecycle/constants");

// New-engine requests (Request Lifecycle v2) keep one status value; include it so their
// chats keep presence once that work lands.
const STATUSES = [...CHAT_READABLE_STATUSES, "lifecycle_v2"];
const MAX = 300;

async function presenceAudience(userId) {
  const { DonationRequest, Donor } = require("../models/formModel");
  const uid = String(userId);
  const [asSeeker, donorDoc] = await Promise.all([
    DonationRequest.find({ seekerId: uid, status: { $in: STATUSES } }).select("donorId").limit(MAX).lean(),
    Donor.findOne({ userId: uid }).select("_id").lean(),
  ]);
  const donorIds = asSeeker.map((r) => r.donorId).filter(Boolean);
  const [donors, asDonor] = await Promise.all([
    donorIds.length ? Donor.find({ _id: { $in: donorIds } }).select("userId").lean() : [],
    donorDoc ? DonationRequest.find({ donorId: donorDoc._id, status: { $in: STATUSES } }).select("seekerId").limit(MAX).lean() : [],
  ]);
  const out = new Set();
  for (const d of donors) if (d.userId) out.add(String(d.userId));
  for (const r of asDonor) if (r.seekerId) out.add(String(r.seekerId));
  out.delete(uid);
  return [uid, ...out];
}

module.exports = { presenceAudience };
