// Viewing private organization documents (F2 hardening).
//
// The server never hands out a storage URL. Instead it issues a random token for one
// document, valid for 2 minutes, that is bound to the first device that opens it (IP
// address and browser) and can be opened at most a few times (PDF viewers fetch more
// than once). The file is streamed through the server with no-store caching, so a link
// copied to someone else does not work and nothing is cached on shared devices.
const crypto = require("crypto");
const Token = require("../../models/organizationDocumentTokenModel");
const storage = require("./documentStorage");

const TOKEN_TTL_SECONDS = 120;
const MAX_OPENS = 5;
const VIEW_PATH = "/organizations/document-view";

const hash = (t) => crypto.createHash("sha256").update(t).digest("hex");
const fingerprint = (req) =>
  hash(`${req.ip || ""}|${String(req.get ? req.get("user-agent") || "" : "")}`).slice(0, 32);

const EXT = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/**
 * Issues a viewing link for a document the caller is already allowed to see.
 * `doc` has storage and mimeType; `actor` is { type: "user"|"admin", id }.
 */
async function issue(doc, actor, { organizationId = null, applicationId = null, documentId = null, label = "document" } = {}) {
  const token = crypto.randomBytes(32).toString("base64url");
  await Token.create({
    tokenHash: hash(token),
    storage: { provider: doc.storage.provider, publicId: doc.storage.publicId, format: doc.storage.format },
    mimeType: doc.mimeType,
    fileName: `${String(label).replace(/[^a-z0-9_-]+/gi, "_").slice(0, 40) || "document"}.${EXT[doc.mimeType] || doc.storage.format}`,
    actorType: actor.type,
    actorId: actor.id,
    organizationId,
    applicationId,
    documentId,
    expiresAt: new Date(Date.now() + TOKEN_TTL_SECONDS * 1000),
  });
  return { token, path: `${VIEW_PATH}/${token}`, expiresInSeconds: TOKEN_TTL_SECONDS, mimeType: doc.mimeType };
}

/** Adds the absolute URL for the server that answered this request. */
function withUrl(link, req) {
  const base = req && req.get ? `${req.protocol}://${req.get("host")}` : "";
  return { ...link, url: `${base}${link.path}` };
}

const deny = (res, status, message) =>
  res
    .status(status)
    .set({ "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" })
    .send(message);

/** GET /organizations/document-view/:token */
async function serve(req, res) {
  try {
    const token = String(req.params.token || "");
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return deny(res, 404, "This link isn't valid.");
    const fp = fingerprint(req);
    const now = new Date();
    // Atomically: not expired, not over the limit, and either unbound or bound to this device.
    const t = await Token.findOneAndUpdate(
      {
        tokenHash: hash(token),
        expiresAt: { $gt: now },
        opens: { $lt: MAX_OPENS },
        $or: [{ boundTo: "" }, { boundTo: fp }],
      },
      { $inc: { opens: 1 }, $set: { boundTo: fp } },
      { new: true },
    ).lean();
    if (!t) return deny(res, 410, "This link has expired or was opened on another device. Open the document again from the app.");
    const buffer = await storage.getDocumentStorage().read(t.storage);
    res.set({
      "Content-Type": t.mimeType,
      "Content-Length": String(buffer.length),
      "Content-Disposition": `inline; filename="${t.fileName}"`,
      "Cache-Control": "no-store, private, max-age=0",
      Pragma: "no-cache",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      "X-Robots-Tag": "noindex, nofollow",
    });
    return res.status(200).send(buffer);
  } catch (err) {
    console.error("[organizations] document view failed:", err.message);
    return deny(res, 502, "The document couldn't be loaded. Please try again.");
  }
}

module.exports = { issue, withUrl, serve, TOKEN_TTL_SECONDS, MAX_OPENS, VIEW_PATH };
