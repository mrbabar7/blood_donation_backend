// HTTP layer of the shared chat (services/chat/hub.js and inbox.js). Every rule is
// enforced in the services; this only maps requests and errors.
const hub = require("../services/chat/hub");
const inbox = require("../services/chat/inbox");
const { sendError } = require("./organizationController");

const handle = (fn, status = 200) => async (req, res) => {
  try {
    res.status(status).json({ success: true, ...(await fn(req)) });
  } catch (err) {
    sendError(res, err);
  }
};
const body = (req) => req.body || {};

exports.list = handle((req) => inbox.list(req.user, { filter: req.query.filter, q: req.query.q, cursor: req.query.cursor || null, limit: req.query.limit }));
exports.summary = handle((req) => inbox.summary(req.user));
/** For the phone itself, also while the app is closed (services/chat/push.js). */
exports.notifications = handle(async (req) => {
  const list = await hub.notifications(req.user);
  // They have reached the phone now. It does not wait for the senders to be told.
  hub.delivered(req.user._id).catch(() => {});
  return list;
});
exports.get = handle(async (req) => ({ conversation: await hub.get(req.user, req.params.key) }));
exports.messages = handle((req) => hub.messages(req.user, req.params.key, { before: req.query.before || null, until: req.query.until || null, limit: req.query.limit }));
exports.send = handle((req) => hub.send(req.user, req.params.key, body(req), req.file || null), 201);
exports.edit = handle((req) => hub.edit(req.user, req.params.key, req.params.id, { text: body(req).text }));
exports.remove = handle((req) => hub.remove(req.user, req.params.key, req.params.id, { everyone: req.query.scope === "everyone" }));
exports.react = handle((req) => hub.react(req.user, req.params.key, req.params.id, { emoji: body(req).emoji || null }));
exports.moveLive = handle((req) => hub.moveLive(req.user, req.params.key, req.params.id, body(req)));
exports.stopLive = handle((req) => hub.stopLive(req.user, req.params.key, req.params.id));
exports.read = handle((req) => hub.read(req.user, req.params.key));
exports.delivered = handle((req) => hub.delivered(req.user._id, { key: req.params.key }));
exports.state = handle((req) => hub.setState(req.user, req.params.key, body(req)));
exports.clear = handle((req) => hub.clear(req.user, req.params.key, { undo: body(req).undo === true }));
exports.removeConversation = handle((req) => hub.clear(req.user, req.params.key, { remove: true }));
exports.block = handle((req) => hub.setBlock(req.user, req.params.key, true));
exports.unblock = handle((req) => hub.setBlock(req.user, req.params.key, false));
exports.report = handle((req) => hub.report(req.user, req.params.key, { messageId: body(req).messageId || null, reason: body(req).reason, note: body(req).note }), 201);

// Photos stream through the server after the access check and are never cached.
exports.image = async (req, res) => {
  try {
    const { buffer, mimeType } = await hub.image(req.user, req.params.key, req.params.id);
    res.set({
      "Content-Type": mimeType,
      "Content-Length": String(buffer.length),
      "Cache-Control": "private, no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
      "Referrer-Policy": "no-referrer",
    });
    res.status(200).end(buffer);
  } catch (err) {
    sendError(res, err);
  }
};
