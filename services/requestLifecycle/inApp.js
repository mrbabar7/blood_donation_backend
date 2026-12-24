// Exactly-once In-App record for new-engine events (blocker TB-6, RL-70).
// One Notification row per (recipient, eventKey): a repeated event (worker retry,
// duplicate tap, second server instance) finds the existing row and adds nothing.
// Push delivery is wired in Step 7; this is the storage it builds on.
function createInApp({ Notification } = {}) {
  const model = () => Notification || require("../../models/notificationModel");

  async function recordOnce({ userId, eventKey, title, message, data = {}, link = "", category = "lifecycle" }) {
    if (!userId || !eventKey) throw new Error("recordOnce needs userId and eventKey");
    const res = await model().updateOne(
      { userId, eventKey },
      {
        $setOnInsert: {
          userId,
          eventKey,
          title: title || "",
          message: message || title || "",
          category,
          data,
          link,
          isRead: false,
          createdAt: new Date(),
        },
      },
      { upsert: true },
    );
    const created = !!(res && (res.upsertedCount || res.upsertedId));
    return { created, id: created && res.upsertedId ? String(res.upsertedId) : null };
  }

  return { recordOnce };
}

module.exports = { createInApp, ...createInApp() };
