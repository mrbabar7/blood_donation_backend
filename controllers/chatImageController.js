// Private photos of donor and seeker chats, for the two people in the request and for
// staff who monitor chats.
const mongoose = require("mongoose");
const { DonationRequest } = require("../models/formModel");
const { isBlockedBetween } = require("../utils/blocks");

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
