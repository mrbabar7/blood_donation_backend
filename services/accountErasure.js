// What happens to a person's data when their account is deleted (services/accountDeletion.js).
// Also used for accounts deleted before a rule here existed (scripts/cleanDeletedAccounts.js),
// so every step works with only a user id and can run again.
//
//  - Records that only served this person are deleted.
//  - Records another person, a blood bank, a hospital or an ambulance service also has keep
//    what happened and when. The person's name, phone, address and position leave them.
//  - Messages are never deleted: they stay with the people they were sent to. In the person's own messages their
//    phone numbers and email are hidden, and places they shared are removed: those would
//    still lead to them after the name is gone.
//  - Reports, moderation evidence, blood request disputes and the audit log are not touched.
const { DELETED_NAME, missingUsers } = require("../utils/deletedAccount");

const model = (name) => require(`../models/${name}`);
// `updatedAt` orders conversations and lists: an erased detail is not the other person's news
const quiet = { timestamps: false };
const HIDDEN = "•••";

// ---- contact details in text ----------------------------------------------------------------

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A digit as people type it here: Latin, Urdu or Arabic numerals. */
const digit = (d) => `[${d}${String.fromCharCode(0x6f0 + Number(d))}${String.fromCharCode(0x660 + Number(d))}]`;
const ANY_DIGIT = "[0-9\u06f0-\u06f9\u0660-\u0669]"; // real characters: MongoDB patterns have no \u escapes

/** Matches these phone numbers and email addresses however they were spaced, or null. */
function contactPattern({ phones = [], emails = [] }) {
  const parts = [];
  // The last ten digits are the same with 0, 92, 0092 or +92 in front
  const numbers = new Set(phones.map((p) => String(p || "").replace(/\D/g, "").slice(-10)).filter((n) => n.length === 10));
  const gap = "[\\s().-]*";
  const country = `(?:\\+${gap})?(?:(?:${digit(0)}${gap}${digit(0)}${gap})?${digit(9)}${gap}${digit(2)}${gap})?(?:${digit(0)}${gap})?`;
  for (const n of numbers) parts.push(`(?<!${ANY_DIGIT})${country}${[...n].map(digit).join(gap)}(?!${ANY_DIGIT})`);
  for (const e of new Set(emails.map((x) => String(x || "").trim().toLowerCase()).filter(Boolean))) parts.push(`(?<![\\w.+-])${escape(e)}(?![\\w-])`);
  return parts.length ? new RegExp(parts.join("|"), "i") : null;
}
const hide = (text, pattern) => String(text || "").replace(new RegExp(pattern.source, "gi"), HIDDEN);

/** The person's phone numbers and email, wherever the app had them. Read before they go. */
async function contactsOf(user, donor) {
  const addresses = await model("addressModel").find({ user: user._id }).select("phone").lean();
  return { phones: [user.phone, donor && donor.mobileNumber, ...addresses.map((a) => a.phone)], emails: [user.email, user.pendingEmail] };
}

// ---- messages ---------------------------------------------------------------------------------

/** Deletes a file, or says so: the message it belongs to is changed either way. */
const removeFile = (storage) =>
  Promise.resolve()
    .then(() => require("./organizations/documentStorage").getDocumentStorage().remove(storage))
    .catch((err) => console.error("[account-deletion] photo not deleted:", err.message));
async function removePhoto(image) {
  if (!image) return;
  if (image.storage || image.publicId) await removeFile(image.storage || image);
  else if (image.url) await require("../utils/imageUpload").deleteStoredImage(image.url);
}

async function hideContacts(userId, contacts) {
  const pattern = contacts && contactPattern(contacts);
  if (!pattern) return;
  for (const name of ["messageModel", "conversationMessageModel"]) {
    const Model = model(name);
    for await (const m of Model.find({ senderId: userId, $or: [{ text: pattern }, { "edits.text": pattern }] }).select("text edits").lean().cursor()) {
      const set = { text: hide(m.text, pattern) };
      if (m.edits) set.edits = m.edits.map((e) => ({ ...e, text: hide(e.text, pattern) }));
      await Model.updateOne({ _id: m._id }, { $set: set }, quiet);
    }
  }
}

/** Shared places read as deleted messages, as if the person had removed them. */
async function removePlaces(userId, at) {
  const place = { senderId: userId, "location.latitude": { $ne: null } };
  await model("messageModel").updateMany(place, { $set: { deletedForEveryone: true, deletedAt: at }, $unset: { location: 1 } }, quiet);
  await model("conversationMessageModel").updateMany(place, { $set: { withdrawnAt: at }, $unset: { location: 1 } }, quiet);
}

/** Messages the person had already deleted for everyone, except what staff removed or someone reported. */
async function clearWithdrawn(userId) {
  const reported = async (Model, ids) => new Set((await Model.distinct("messageId", { messageId: { $in: ids } })).map(String));
  for (const [name, gone, Reports] of [
    ["messageModel", { deletedForEveryone: true, removedByStaff: { $ne: true } }, model("chatModerationModels").ChatFlag],
    ["conversationMessageModel", { withdrawnAt: { $ne: null } }, model("conversationReportModel")],
  ]) {
    const Model = model(name);
    const rows = await Model.find({ senderId: userId, ...gone, $or: [{ text: { $ne: "" } }, { image: { $exists: true } }, { edits: { $exists: true } }] }).select("image").lean();
    const evidence = await reported(Reports, rows.map((m) => m._id));
    for (const m of rows.filter((x) => !evidence.has(String(x._id)))) {
      await removePhoto(m.image);
      await Model.updateOne({ _id: m._id }, { $set: { text: "" }, $unset: { image: 1, edits: 1 } }, quiet);
    }
  }
}

async function eraseInMessages(userId, contacts, at) {
  await clearWithdrawn(userId);
  await hideContacts(userId, contacts);
  await removePlaces(userId, at);
  const ConversationMessage = model("conversationMessageModel");
  await ConversationMessage.updateMany({ senderId: userId }, { $set: { senderName: DELETED_NAME } }, quiet);
  const { refreshPreview } = require("./chat/hub");
  for (const id of await ConversationMessage.distinct("conversationId", { senderId: userId })) await refreshPreview(id);
}

// ---- requests ---------------------------------------------------------------------------------

const NO_COORDS = { latitude: null, longitude: null };

async function eraseBloodRequests(userId) {
  const { DonationRequest } = model("formModel");
  await DonationRequest.updateMany(
    { seekerId: userId },
    { $set: { seekerName: DELETED_NAME, seekerPhone: "", "seekerLocation.addressLine": "", "seekerLocation.coords": NO_COORDS } },
    quiet,
  );
  await model("bloodRequestModel").updateMany(
    { seekerId: userId },
    { $set: { seekerName: DELETED_NAME, seekerPhone: "", notes: "", "location.addressId": null, "location.addressLine": "", "location.coords": NO_COORDS } },
    quiet,
  );
}

/**
 * Ambulance trips and hospital requests. The service keeps the vehicle, department, steps,
 * times and what its own staff wrote. A patient who is someone else keeps their name only
 * where the service was really given: that is the service's own record of a patient.
 */
async function eraseServiceRequests(userId, name) {
  const Trip = model("ambulanceTripModel");
  const CareRequest = model("hospitalCareRequestModel");
  const Notification = model("notificationModel");
  const owned = { requesterId: userId, open: { $ne: true } };
  const written = { arrayFilters: [{ "h.by": "requester" }], ...quiet };

  // Staff were told the pickup address in their notifications
  for (const t of await Trip.find({ ...owned, "pickup.address": { $ne: "" } }).select("organizationId pickup.address").lean()) {
    const staff = await model("organizationMembershipModel").distinct("userId", { organizationId: t.organizationId });
    await Notification.updateMany(
      { userId: { $in: staff }, "data.tripId": String(t._id) },
      [{ $set: { message: { $replaceAll: { input: "$message", find: { $literal: t.pickup.address }, replacement: "the pickup point" } } } }],
      { ...quiet, updatePipeline: true },
    );
  }
  const nowhere = { address: "", lat: null, lng: null };
  await Trip.updateMany({ ...owned, patientName: { $ne: "" }, $or: [{ status: { $ne: "completed" } }, ...(name ? [{ patientName: name }] : [])] }, { $set: { patientName: DELETED_NAME } }, quiet);
  await Trip.updateMany(owned, { $set: { requesterName: DELETED_NAME, contactPhone: "", note: "", pickup: nowhere, destination: nowhere, "history.$[h].note": "" } }, written);

  await CareRequest.updateMany({ ...owned, $or: [{ status: { $nin: ["completed"] } }, { "patient.relation": "self" }] }, { $set: { "patient.name": DELETED_NAME } }, quiet);
  await CareRequest.updateMany(owned, { $set: { requesterName: DELETED_NAME, contactPhone: "", note: "", "history.$[h].note": "" } }, written);
}

// ---- organizations -----------------------------------------------------------------------------

/**
 * Registrations that never became an approved organization lose their documents and the
 * representative's identity. An approved organization's own registration stays.
 */
async function eraseRegistrations(userId, at) {
  const Application = model("organizationApplicationModel");
  const OrgDocument = model("organizationDocumentModel");
  const Request = model("organizationRequestModel");
  const Invitation = model("organizationInvitationModel");
  for (const app of await Application.find({ applicantId: userId, status: { $in: ["withdrawn", "rejected"] }, "representative.fullName": { $ne: DELETED_NAME } }).select("_id").lean()) {
    for (const d of await OrgDocument.find({ applicationId: app._id, "storage.publicId": { $ne: "" }, status: { $ne: "erased" } }).lean()) {
      await removeFile(d.storage);
      await OrgDocument.updateOne({ _id: d._id }, { $set: { status: "erased", endedAt: d.endedAt || at, erasedAt: at, originalName: "", "storage.publicId": "" } });
    }
    await Application.updateOne(
      { _id: app._id },
      { $set: { "representative.fullName": DELETED_NAME, "representative.cnic": "", "branch.phone": "", "services.email": "", "services.secondPhone": "", identityErasedAt: at } },
      quiet,
    );
  }
  // Ownership transfers to this person that were not completed
  for (const r of await Request.find({ type: "ownership_transfer", targetUserId: userId, open: false, status: { $ne: "approved" } }).select("files data").lean()) {
    const set = { targetName: DELETED_NAME, identityErasedAt: at };
    if (r.data && r.data.newOwner) set["data.newOwner"] = { fullName: DELETED_NAME, designation: "", cnic: "" };
    for (const f of r.files.filter((x) => String(x.uploadedBy) === String(userId) && x.status !== "erased")) {
      await removeFile(f.storage);
      await Request.updateOne({ _id: r._id, "files._id": f._id }, { $set: { "files.$.status": "erased", "files.$.originalName": "", "files.$.storage.publicId": "" } }, quiet);
    }
    await Request.updateOne({ _id: r._id }, { $set: set }, quiet);
  }
  await Invitation.updateMany({ targetUserId: userId }, { $set: { targetName: DELETED_NAME } }, quiet);
}

// ---- support team --------------------------------------------------------------------------------

/**
 * The support chat goes, unless it holds a problem report about a blood request: that
 * concerns another person too, so it stays without the name. Calls keep only their times.
 */
async function eraseSupport(userId, contacts, at) {
  const { SupportMessage, SupportConversation } = model("supportMessageModel");
  const SupportCall = model("supportCallModel");
  if (await SupportMessage.exists({ userId, kind: "problem_report" })) {
    await SupportMessage.updateMany({ userId, senderType: "user" }, { $set: { senderName: DELETED_NAME } }, quiet);
    const pattern = contacts && contactPattern(contacts);
    const clean = async (Model, field) => {
      if (!pattern) return;
      for (const m of await Model.find({ userId, [field]: pattern }).select(field).lean()) await Model.updateOne({ _id: m._id }, { $set: { [field]: hide(m[field], pattern) } }, quiet);
    };
    await clean(SupportMessage, "text");
    await clean(SupportConversation, "lastMessagePreview");
    await SupportConversation.updateOne({ userId, status: "open" }, { $set: { status: "resolved", resolvedAt: at, resolvedBy: "Account deleted" } });
    await SupportConversation.updateOne({ userId }, { $set: { unreadByAdmin: 0, waitingSince: null } }, quiet);
  } else {
    await SupportMessage.deleteMany({ userId });
    await SupportConversation.deleteOne({ userId });
  }
  await SupportCall.updateMany({ userId }, { $set: { userName: DELETED_NAME, notes: "" } }, quiet);
  // Nobody can be called back any more
  await SupportCall.updateMany({ userId, status: "missed", disposition: "" }, { $set: { disposition: "other" } }, quiet);
  const DataRequest = model("dataRequestModel");
  await DataRequest.updateMany({ userId }, { $set: { requesterName: DELETED_NAME } }, quiet);
  await DataRequest.updateMany({ userId, type: "deletion", status: "in_progress" }, { $set: { status: "completed", fulfilledAt: at } });
}

// ---- the whole ------------------------------------------------------------------------------------

/** Copies on records that stay. `person` = { _id, name, phone, email, contacts, donorId }; only the id is needed. */
async function eraseShared(person, at) {
  const userId = person._id;
  const Conversation = model("conversationModel");
  if (person.name) {
    const orgs = await model("organizationMembershipModel").distinct("organizationId", { userId });
    if (orgs.length) await Conversation.updateMany({ organizationId: { $in: orgs }, orgReadByName: person.name }, { $set: { orgReadByName: "" } }, quiet);
  }
  await eraseInMessages(userId, person.contacts, at);
  await eraseBloodRequests(userId);
  await eraseServiceRequests(userId, person.name);
  await eraseRegistrations(userId, at);
  await eraseSupport(userId, person.contacts, at);
  const Review = model("reviewModel");
  const pattern = person.contacts && contactPattern(person.contacts);
  for (const r of await Review.find({ userId }).select("comment").lean()) {
    await Review.updateOne({ _id: r._id }, { $set: { name: DELETED_NAME, city: "", originalComment: "", ...(pattern ? { comment: hide(r.comment, pattern) } : {}) } }, quiet);
  }
}

/** Records that only served this person. */
async function removeOwn(person) {
  const userId = person._id;
  await Promise.all([
    model("addressModel").deleteMany({ user: userId }),
    model("notificationModel").deleteMany({ userId }),
    model("chatStateModel").deleteMany({ userId }),
    model("chatDeletionModel").deleteMany({ userId }),
    model("blockModel").deleteMany({ $or: [{ blockerId: userId }, { blockedId: userId }] }),
    model("organizationBlockModel").deleteMany({ userId }),
    model("availabilitySubscriptionModel").deleteMany({ $or: [{ seekerId: userId }, ...(person.donorId ? [{ donorId: person.donorId }] : [])] }),
    model("idempotencyKeyModel").deleteMany({ userId }),
    model("sendLimitModel").deleteMany({ userId }),
    model("emailCodeModel").deleteMany({ userId }),
    person.phone && model("phoneOtpModel").deleteMany({ phone: person.phone }),
    person.email && model("emailLogModel").deleteMany({ to: person.email }),
  ]);
}

/** User ids that shared or private records still name although the account is gone. */
async function forgottenPeople() {
  const { DonationRequest } = model("formModel");
  const { SupportConversation } = model("supportMessageModel");
  const sources = [
    [DonationRequest, "seekerId"],
    [model("bloodRequestModel"), "seekerId"],
    [model("ambulanceTripModel"), "requesterId"],
    [model("hospitalCareRequestModel"), "requesterId"],
    [model("messageModel"), "senderId"],
    [model("conversationMessageModel"), "senderId"],
    [model("organizationApplicationModel"), "applicantId"],
    [model("organizationInvitationModel"), "targetUserId"],
    [SupportConversation, "userId"],
    [model("supportCallModel"), "userId"],
    [model("dataRequestModel"), "userId"],
    [model("reviewModel"), "userId"],
    [model("addressModel"), "user"],
    [model("notificationModel"), "userId"],
  ];
  const ids = new Set();
  for (const [Model, field] of sources) for (const id of await missingUsers(await Model.distinct(field))) ids.add(id);
  return [...ids];
}

module.exports = { forgottenPeople, contactPattern, hide, contactsOf, eraseShared, removeOwn };
