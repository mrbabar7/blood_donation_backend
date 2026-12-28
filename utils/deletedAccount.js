// A person whose account was deleted, as everyone else sees them.
//
// Deleting an account removes the User document, so "has no User document" is what
// deleted means. That also covers accounts deleted before this file existed.
// The app shows this exact name in its own language (src/utils/deletedAccount.ts there).
const DELETED_NAME = "Deleted account";

const { isValidObjectId } = require("mongoose");

/** Of these user ids, the ones without an account any more, as strings. */
async function missingUsers(ids) {
  const wanted = [...new Set(ids.filter((id) => id && isValidObjectId(id)).map(String))];
  if (!wanted.length) return new Set();
  const found = await require("../models/userMode").find({ _id: { $in: wanted } }).select("_id").lean();
  const alive = new Set(found.map((u) => String(u._id)));
  return new Set(wanted.filter((id) => !alive.has(id)));
}

/**
 * The other person of blood requests where the donor or seeker can't be loaded any more:
 * Map of card id -> { userId, deleted }. A deleted donor profile leaves only its id on the
 * card, so the person is found through the messages. `deleted` is false for someone who
 * removed only their donor profile and still has an account.
 */
async function absentPeople(cardIds, me) {
  const out = new Map();
  if (!cardIds.length) return out;
  const { DonationRequest } = require("../models/formModel");
  const Message = require("../models/messageModel");
  const cards = await DonationRequest.find({ _id: { $in: cardIds } }).select("seekerId donorAccountDeletedAt").lean();
  const other = async (c) => {
    if (String(c.seekerId) !== String(me)) return String(c.seekerId);
    const m = await Message.findOne({ requestId: c._id }).select("senderId receiverId").lean();
    return m ? String(String(m.senderId) === String(me) ? m.receiverId : m.senderId) : null;
  };
  const people = await Promise.all(cards.map(async (c) => ({ c, userId: await other(c) })));
  const missing = await missingUsers(people.map((p) => p.userId));
  for (const { c, userId } of people) out.set(String(c._id), { userId, deleted: !!c.donorAccountDeletedAt || missing.has(userId) });
  return out;
}

module.exports = { DELETED_NAME, missingUsers, absentPeople };
