// Deleting an account, the same way from every place it can be deleted (both app routes
// and an admin fulfilling a deletion request).
//
// What ends: the person's open blood requests, requests to blood banks, ambulance trips,
// hospital requests, calls, live location, memberships, sessions and notifications.
// What goes: the account, the donor profile, the person's own private records, and copies
// of their name, phone and address on records other people can still open.
// What stays: every conversation and its messages, because they belong to the other person
// too; the steps and times of requests; and reports and records kept for the platform team.
//
// The User document goes last, so a deletion that failed half-way can be started again.
const { DELETED_NAME } = require("../utils/deletedAccount");

const refuse = (messageKey, cardId = null) => ({ ok: false, code: "ACCOUNT_COMMITTED", cardId, messageKey });
/** Cleaning up around a deletion must not stop it. */
const quietly = (what, p) => Promise.resolve(p).catch((err) => console.error(`[account-deletion] ${what}:`, err.message));

/** Someone is in the ambulance, or this person is driving it. */
async function onTheRoad(userId) {
  const Trip = require("../models/ambulanceTripModel");
  if (await Trip.exists({ requesterId: userId, status: "transporting" })) return "accountDeletePatientOnBoard";
  if (await Trip.exists({ driverUserId: userId, open: true })) return "accountDeleteDriving";
  return null;
}

/** Blood request cards the person takes part in, with the other person of each. */
async function sharedCards(userId, donor) {
  const { DonationRequest, Donor } = require("../models/formModel");
  const who = donor ? { $or: [{ seekerId: userId }, { donorId: donor._id }] } : { seekerId: userId };
  const cards = await DonationRequest.find(who).select("seekerId donorId").lean();
  const donors = new Map((await Donor.find({ _id: { $in: cards.map((c) => c.donorId) } }).select("userId").lean()).map((d) => [String(d._id), d.userId]));
  return cards.map((c) => ({ id: c._id, otherUserId: String(c.seekerId) === String(userId) ? donors.get(String(c.donorId)) || null : c.seekerId }));
}

/** Ends ringing and running calls. The other phone leaves its call screen on call:end. */
async function endCalls(userId) {
  const Call = require("../models/callModel");
  const callState = require("./callStateService");
  const sockets = require("./socketService");
  const ended = [];
  for (const c of await Call.find({ $or: [{ callerId: userId }, { calleeId: userId }], status: { $in: ["ringing", "accepted"] } }).lean()) {
    const ringing = c.status === "ringing";
    const r = await callState.endCall({ callId: c._id, userId });
    if (!r.changed) continue;
    ended.push(r.call);
    const outgoing = String(c.callerId) === String(userId);
    const other = String(outgoing ? c.calleeId : c.callerId);
    sockets.emitToUser(other, "call:end", { requestId: String(c.requestId), fromUserId: String(userId), callId: String(c._id) });
    if (ringing && outgoing) {
      // The app may be closed: take the ringing notification away
      const callee = await require("../models/userMode").findById(other).select("fcmToken pushToken").lean();
      if (callee) await require("./callPushService").sendCallCancelledPush({ call: r.call, callee, reason: "missed" });
    }
  }
  await require("./supportCallService").endForUser(userId);
  return ended;
}

/** Copies of the person's name, phone and address on records that stay. */
async function anonymize(user, donor, now) {
  const { DonationRequest } = require("../models/formModel");
  const model = (name) => require(`../models/${name}`);
  const userId = user._id;
  // `updatedAt` orders conversations and lists: it is not the other person's news
  const quiet = { timestamps: false };
  const owned = { requesterId: userId };
  const Conversation = model("conversationModel");
  const ConversationMessage = model("conversationMessageModel");
  const memberships = await model("organizationMembershipModel").find({ userId }).select("organizationId").lean();
  await Promise.all([
    DonationRequest.updateMany(
      { seekerId: userId },
      { $set: { seekerName: DELETED_NAME, seekerPhone: "", "seekerLocation.addressLine": "", "seekerLocation.coords": { latitude: null, longitude: null } } },
      quiet,
    ),
    model("bloodRequestModel").updateMany(
      { seekerId: userId },
      { $set: { seekerName: DELETED_NAME, seekerPhone: "", notes: "", "location.addressId": null, "location.addressLine": "", "location.coords": { latitude: null, longitude: null } } },
      quiet,
    ),
    donor && DonationRequest.updateMany({ donorId: donor._id }, { $set: { donorAccountDeletedAt: now } }, quiet),
    model("ambulanceTripModel").updateMany(owned, { $set: { requesterName: DELETED_NAME, contactPhone: "" } }, quiet),
    user.name && model("ambulanceTripModel").updateMany({ ...owned, patientName: user.name }, { $set: { patientName: DELETED_NAME } }, quiet),
    model("hospitalCareRequestModel").updateMany(owned, { $set: { requesterName: DELETED_NAME, contactPhone: "" } }, quiet),
    model("hospitalCareRequestModel").updateMany({ ...owned, "patient.relation": "self" }, { $set: { "patient.name": DELETED_NAME } }, quiet),
    ConversationMessage.updateMany({ senderId: userId }, { $set: { senderName: DELETED_NAME } }, quiet),
    user.name && memberships.length && Conversation.updateMany({ organizationId: { $in: memberships.map((m) => m.organizationId) }, orgReadByName: user.name }, { $set: { orgReadByName: "" } }, quiet),
    model("reviewModel").updateMany({ userId }, { $set: { name: DELETED_NAME, city: "" } }, quiet),
  ]);
}

/** Records that only served this person. */
async function removeOwnRecords(user, donor) {
  const model = (name) => require(`../models/${name}`);
  const userId = user._id;
  await Promise.all([
    model("addressModel").deleteMany({ user: userId }),
    model("notificationModel").deleteMany({ userId }),
    model("chatStateModel").deleteMany({ userId }),
    model("chatDeletionModel").deleteMany({ userId }),
    model("blockModel").deleteMany({ $or: [{ blockerId: userId }, { blockedId: userId }] }),
    model("organizationBlockModel").deleteMany({ userId }),
    model("availabilitySubscriptionModel").deleteMany({ $or: [{ seekerId: userId }, ...(donor ? [{ donorId: donor._id }] : [])] }),
    model("idempotencyKeyModel").deleteMany({ userId }),
    model("sendLimitModel").deleteMany({ userId }),
    user.phone && model("phoneOtpModel").deleteMany({ phone: user.phone }),
  ]);
  // Not waited for: the photo store can be slow
  if (user.profilePicture) quietly("profile photo", require("../utils/imageUpload").deleteStoredImage(user.profilePicture));
}

/** Open screens and chat lists of everyone who shared a conversation load it again. */
async function tellOthers(cards, conversations) {
  const live = require("./chat/live");
  const keys = require("./chat/keys");
  for (const c of cards) if (c.otherUserId) live.emit(c.otherUserId, "chat:context", { key: keys.ofRequest(c.id) });
  const { orgAudience } = require("./chat/conversations");
  for (const conv of conversations) {
    for (const u of await orgAudience(conv, { reply: false })) live.emit(u, "chat:context", { key: keys.ofService(conv._id, "org") });
  }
}

/**
 * Deletes the account of `user`. Returns { ok: true }, or a refusal with `messageKey`
 * (utils/localizedMessages.js) while someone depends on this person right now.
 */
async function deleteAccount(user, { now = Date.now() } = {}) {
  const userId = user._id;
  const User = require("../models/userMode");
  const { Donor } = require("../models/formModel");

  const road = await onTheRoad(userId);
  if (road) return refuse(road);
  // Refused while committed to a blood request (RL-51, Q-LOCK-6); otherwise the person's
  // open cards end as Account Closed and the other party is told.
  const closure = await require("../controllers/requestLifecycleController").closeAccountForUser(userId);
  if (!closure.ok) return refuse("accountDeleteCommitted", closure.cardId || null);
  await require("./organizations/trips").closeForRequester(userId, { now });
  // The ambulance may have picked the patient up a moment ago
  if (await onTheRoad(userId)) return refuse("accountDeletePatientOnBoard");
  await require("./organizations/careRequests").closeForRequester(userId, { now });
  // Applications are withdrawn, memberships end, and blood bank requests close.
  await require("./organizations/applications").closeForAccount(userId);

  const donor = await Donor.findOne({ userId }).select("_id").lean();
  const cards = await sharedCards(userId, donor);
  const conversations = await require("../models/conversationModel").find({ userId, messageCount: { $gt: 0 } }).lean();
  // After the requests ended, so no new call can start in between
  const calls = (await quietly("calls", endCalls(userId))) || [];
  await require("../models/messageModel").updateMany({ senderId: userId, "location.isLive": true }, { $set: { "location.isLive": false } }, { timestamps: false });
  await anonymize(user, donor, new Date(now));

  await Donor.deleteMany({ userId });
  await User.deleteOne({ _id: userId });
  await require("../utils/sessionService").purgeUserSessions(userId);

  await quietly("private records", removeOwnRecords(user, donor));
  const { invalidate } = require("../utils/ttlCache");
  for (const c of cards) invalidate(`callauth:${c.id}`);
  for (const call of calls) await require("./socketService").publishCallUpdate(call);
  await quietly("open screens", tellOthers(cards, conversations));
  return { ok: true };
}

module.exports = { deleteAccount };
