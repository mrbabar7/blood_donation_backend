// Who may see a person's online status: only the people they have a donor and seeker
// conversation with (a blood request whose chat is still readable), and their own other
// devices. This replaces a platform-wide broadcast that let any signed-in user watch
// everyone's online status (security report: "presence broadcast").
// People blocked in either direction are left out, and nobody hears about someone who
// switched their online status off.
// Service conversations with organizations show no personal online status at all.
const { CARDS } = require("./requestLifecycle/queries");

const MAX = 300;

async function presenceAudience(userId) {
  const { DonationRequest, Donor } = require("../models/formModel");
  const uid = String(userId);
  const { readPrefs } = require("../utils/notificationPrefs");
  const { blockedEitherWay } = require("../utils/blocks");
  const user = await require("../models/userMode").findById(uid).select("notificationPrefs").lean();
  if (user && readPrefs(user).onlineStatus === false) return [uid];
  const [asSeeker, donorDoc] = await Promise.all([
    DonationRequest.find({ ...CARDS, seekerId: uid }).select("donorId").limit(MAX).lean(),
    Donor.findOne({ userId: uid }).select("_id").lean(),
  ]);
  const donorIds = asSeeker.map((r) => r.donorId).filter(Boolean);
  const [donors, asDonor] = await Promise.all([
    donorIds.length ? Donor.find({ _id: { $in: donorIds } }).select("userId").lean() : [],
    donorDoc ? DonationRequest.find({ ...CARDS, donorId: donorDoc._id }).select("seekerId").limit(MAX).lean() : [],
  ]);
  const out = new Set();
  for (const d of donors) if (d.userId) out.add(String(d.userId));
  for (const r of asDonor) if (r.seekerId) out.add(String(r.seekerId));
  out.delete(uid);
  for (const id of await blockedEitherWay(uid)) out.delete(String(id));
  return [uid, ...out];
}

module.exports = { presenceAudience };
