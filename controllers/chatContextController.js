// The donation request behind a donor and seeker chat, for the card at the top of the
// chat screen: status, blood group, city and the steps so far, plus whether the chat
// is open for writing. Only the two people in the request may read it, and not while
// one has blocked the other. Contact details are not repeated here.
const mongoose = require("mongoose");
const { DonationRequest } = require("../models/formModel");
const { CHAT_READABLE_STATUSES, CHAT_WRITABLE_STATUSES } = require("../services/donationLifecycle/constants");
const { isBlockedBetween } = require("../utils/blocks");

// Who may read and write. After the Request Lifecycle (PR 3) is merged its chatAccess
// decides for both engines; until then the legacy status lists apply.
let chatAccess;
try {
  chatAccess = require("../services/requestLifecycle/chatAccess").chatAccess;
} catch (_) {
  chatAccess = (r) => ({ read: CHAT_READABLE_STATUSES.includes(r.status), write: CHAT_WRITABLE_STATUSES.includes(r.status) });
}

const STEPS = [
  ["requestedAt", "pending"],
  ["lockedAt", "locked"],
  ["onHoldAt", "on_hold"],
  ["donationStartedAt", "donation_started"],
  ["seekerNotYetAt", "seeker_not_yet"],
  ["seekerAgreedAt", "donation_agreed"],
  ["donorMarkedDonatedAt", "donor_marked_donated"],
  ["completedAt", "completed"],
  ["releasedAt", "released"],
  ["donorUnableAt", "donor_unable"],
  ["reportedAt", "reported"],
  ["expiredAt", "expired"],
];

function contextView(r, side) {
  // New-engine cards (Request Lifecycle) show their own status in the app; only the
  // engine is returned so the chat can leave the card to them.
  if (r.engine === "v2") return { requestId: String(r._id), side, engine: "v2", canWrite: chatAccess(r).write };
  const history = STEPS.filter(([f]) => r[f]).map(([f, status]) => ({ status, at: new Date(r[f]).toISOString() }));
  history.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return {
    requestId: String(r._id),
    side,
    status: r.status,
    bloodGroup: r.requestedBloodType,
    city: (r.seekerLocation && r.seekerLocation.city) || "",
    requestedAt: r.requestedAt || r.createdAt || null,
    engine: "legacy",
    canWrite: chatAccess(r).write,
    history,
  };
}

exports.contextView = contextView;

exports.getContext = async (req, res) => {
  try {
    const me = String(req.user.id || req.user._id);
    const { requestId } = req.params;
    if (!mongoose.isValidObjectId(requestId)) return res.status(404).json({ success: false, message: "Not found." });
    const r = await DonationRequest.findById(requestId).populate({ path: "donorId", select: "userId" }).lean();
    const donorUserId = r && r.donorId && r.donorId.userId ? String(r.donorId.userId) : null;
    const seekerUserId = r ? String(r.seekerId) : null;
    if (!r || (me !== donorUserId && me !== seekerUserId)) {
      return res.status(403).json({ success: false, message: "You are not part of this conversation." });
    }
    if (!chatAccess(r).read) {
      return res.status(403).json({ success: false, message: "Chat unlocks once this request is accepted." });
    }
    const other = me === seekerUserId ? donorUserId : seekerUserId;
    if (other && (await isBlockedBetween(me, other))) {
      return res.status(403).json({ success: false, message: "This conversation is unavailable." });
    }
    return res.json({ success: true, context: contextView(r, me === seekerUserId ? "seeker" : "donor") });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Couldn't load the request." });
  }
};

// GET /chat/:requestId/image/:key: a private photo for one of the two people in the
// request. Not cached anywhere, and gone once the message is deleted for everyone.
exports.getImage = async (req, res) => {
  try {
    const me = String(req.user.id || req.user._id);
    const { requestId, key } = req.params;
    if (!mongoose.isValidObjectId(requestId) || !/^[a-f0-9]{32}$/.test(String(key))) return res.status(404).end();
    const r = await DonationRequest.findById(requestId).populate({ path: "donorId", select: "userId" }).lean();
    const donorUserId = r && r.donorId && r.donorId.userId ? String(r.donorId.userId) : null;
    const seekerUserId = r ? String(r.seekerId) : null;
    if (!r || (me !== donorUserId && me !== seekerUserId)) return res.status(404).end();
    const other = me === seekerUserId ? donorUserId : seekerUserId;
    if (other && (await isBlockedBetween(me, other))) return res.status(404).end();
    const Message = require("../models/messageModel");
    const m = await Message.findOne({ requestId: r._id, "image.key": key }).lean();
    if (!m || m.deletedForEveryone || (m.deletedFor || []).some((id) => String(id) === me) || !m.image.storage) return res.status(404).end();
    return sendImage(res, m.image);
  } catch (err) {
    return res.status(err && err.status === 404 ? 404 : 502).end();
  }
};

async function sendImage(res, image) {
  const buffer = await require("../services/organizations/documentStorage").getDocumentStorage().read(image.storage);
  res.set({
    "Content-Type": image.mimeType || "image/jpeg",
    "Content-Length": String(buffer.length),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
    "Cross-Origin-Resource-Policy": "same-site",
  });
  return res.status(200).end(buffer);
}
exports.sendImage = sendImage;

// GET /admin/chat-images/:messageId: the same photo for the chat monitor (monitor_chats).
exports.adminImage = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.messageId)) return res.status(404).end();
    const Message = require("../models/messageModel");
    const m = await Message.findById(req.params.messageId).lean();
    if (!m || !m.image || !m.image.storage) return res.status(404).end();
    return sendImage(res, m.image);
  } catch (err) {
    return res.status(502).end();
  }
};
