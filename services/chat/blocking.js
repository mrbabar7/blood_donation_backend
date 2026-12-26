// Blocking a person, from the chat or from Privacy settings. Both directions stop: no
// messages, reactions, typing, live location or calls, on the server. The history stays.
const Block = require("../../models/blockModel");
const live = require("./live");
const push = require("./push");
const keys = require("./keys");

/** Blood requests the two people share. */
async function sharedRequests(a, b) {
  const { DonationRequest, Donor } = require("../../models/formModel");
  const donors = await Donor.find({ userId: { $in: [a, b] } }).select("userId").lean();
  const donorOf = (u) => donors.filter((d) => String(d.userId) === String(u)).map((d) => d._id);
  return (await DonationRequest.find({ $or: [{ seekerId: a, donorId: { $in: donorOf(b) } }, { seekerId: b, donorId: { $in: donorOf(a) } }] }).select("_id").lean()).map((r) => r._id);
}

/** Both people's open screens load the conversation again; neither is told who blocked. */
async function refresh(a, b, requestIds) {
  for (const id of requestIds) for (const u of [a, b]) live.emit(u, "chat:context", { key: keys.ofRequest(id) });
}

async function block(blockerId, blockedId) {
  await Block.updateOne({ blockerId, blockedId }, { $setOnInsert: { blockerId, blockedId } }, { upsert: true });
  const ids = await sharedRequests(blockerId, blockedId);
  const Message = require("../../models/messageModel");
  await Message.updateMany({ requestId: { $in: ids }, "location.isLive": true }, { $set: { "location.isLive": false } });
  await refresh(blockerId, blockedId, ids);
  for (const id of ids) await push.clear({ userId: blockerId, key: keys.ofRequest(id) });
}

async function unblock(blockerId, blockedId) {
  await Block.deleteOne({ blockerId, blockedId });
  await refresh(blockerId, blockedId, await sharedRequests(blockerId, blockedId));
}

module.exports = { block, unblock };
