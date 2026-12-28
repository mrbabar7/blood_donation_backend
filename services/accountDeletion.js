// Deleting an account, the same way from every place it can be deleted (both app routes
// and an admin fulfilling a deletion request).
//
// What ends: the person's open blood requests, requests to blood banks, ambulance trips,
// hospital requests, calls, live location, memberships, sessions and notifications.
// What goes and what stays on the records of others: services/accountErasure.js.
//
// The User document goes last, so a deletion that failed half-way can be started again.
const erasure = require("./accountErasure");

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
async function endCalls(user) {
  const userId = user._id;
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
    if (ringing) {
      // The app may be closed: take the ringing notification away. When the person was being
      // called, their other phones may be ringing (`user` still has the tokens lock() removed).
      const callee = outgoing ? await require("../models/userMode").findById(other).select("fcmToken pushToken").lean() : user;
      if (callee) await require("./callPushService").sendCallCancelledPush({ call: r.call, callee, reason: "missed" });
    }
  }
  await require("./supportCallService").endForUser(userId);
  return ended;
}

const PHOTO_RETRY_MS = [0, 5000, 60000];
/** The photo has a public link, so a failed deletion is tried again. Not waited for. */
async function removeProfilePhoto(url) {
  const { deleteStoredImage } = require("../utils/imageUpload");
  for (const ms of PHOTO_RETRY_MS) {
    if (ms) await new Promise((r) => setTimeout(r, ms).unref());
    if ((await deleteStoredImage(url)) !== false) return;
  }
  console.error("[account-deletion] a profile photo could not be deleted from storage");
}

/** Every other device signs out now, so nothing can be sent or accepted while the rest is cleaned up. */
async function lock(userId, sessionId) {
  await require("../utils/sessionService").revokeAllForUser(userId, "account_closed", sessionId);
  await require("../models/userMode").updateOne({ _id: userId }, { $set: { token: null, pushToken: null, fcmToken: null, expoPushToken: null, voipPushToken: null } });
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
 * Deletes the account of `user`. `sessionId` is the session that asked: it lasts until the
 * end, so a deletion that failed half-way can be started again from the same screen.
 * Returns { ok: true }, or a refusal with `messageKey` (utils/localizedMessages.js) while
 * someone depends on this person right now.
 */
async function deleteAccount(user, { now = Date.now(), sessionId = null } = {}) {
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
  await lock(userId, sessionId);
  await require("./organizations/careRequests").closeForRequester(userId, { now });
  // Applications are withdrawn, memberships end, and blood bank requests close.
  await require("./organizations/applications").closeForAccount(userId);

  const donor = await Donor.findOne({ userId }).select("_id mobileNumber").lean();
  const cards = await sharedCards(userId, donor);
  const conversations = await require("../models/conversationModel").find({ userId, messageCount: { $gt: 0 } }).lean();
  // After the requests ended, so no new call can start in between
  const calls = (await quietly("calls", endCalls(user))) || [];
  const { DonationRequest } = require("../models/formModel");
  if (donor) await DonationRequest.updateMany({ donorId: donor._id }, { $set: { donorAccountDeletedAt: new Date(now) } }, { timestamps: false });
  const person = { _id: userId, name: user.name, phone: user.phone, email: user.email, contacts: await erasure.contactsOf(user, donor), donorId: donor && donor._id };
  await erasure.eraseShared(person, new Date(now));

  await Donor.deleteMany({ userId });
  await User.deleteOne({ _id: userId });
  await require("../utils/sessionService").purgeUserSessions(userId);

  await quietly("private records", erasure.removeOwn(person));
  if (user.profilePicture) quietly("profile photo", removeProfilePhoto(user.profilePicture));
  const { invalidate } = require("../utils/ttlCache");
  for (const c of cards) invalidate(`callauth:${c.id}`);
  for (const call of calls) await require("./socketService").publishCallUpdate(call);
  await quietly("open screens", tellOthers(cards, conversations));
  return { ok: true };
}

module.exports = { deleteAccount };
