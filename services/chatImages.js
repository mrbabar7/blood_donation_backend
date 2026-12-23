// Private photos for donor and seeker chat. New photos are stored as authenticated files
// (never a public link) and served through GET /chat/:requestId/image/:key, which checks
// that the caller is one of the two people in that request. Photos sent before this
// change keep their old public links: moving stored files is out of scope.
const crypto = require("crypto");
const { ImageUploadError, MAX_IMAGE_BYTES } = require("../utils/imageUpload");
const docs = require("./organizations/documentStorage");

const DATA_URI = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/;
const FOLDER = "chat_private_ds";

/** Stores a photo from a data URI. Returns the message's image fields. */
async function savePrivateChatImage(dataUri, requestId) {
  const m = DATA_URI.exec(String(dataUri || ""));
  if (!m) throw new ImageUploadError("Invalid image data. Please choose the photo again.");
  const buffer = Buffer.from(m[2], "base64");
  if (buffer.length > MAX_IMAGE_BYTES) throw new ImageUploadError("Photos can be up to 5 MB.", 413);
  let checked;
  try {
    checked = docs.checkDocumentFile({ buffer, mimetype: m[1].toLowerCase() });
  } catch (_) {
    throw new ImageUploadError("Please send a JPG, PNG or WEBP photo.");
  }
  if (checked.mimeType === "application/pdf") throw new ImageUploadError("Please send a JPG, PNG or WEBP photo.");
  const saved = await docs.getDocumentStorage().save({ buffer }, { ext: checked.ext, folder: FOLDER });
  const key = crypto.randomBytes(16).toString("hex");
  return {
    url: `/chat/${requestId}/image/${key}`,
    key,
    storage: { provider: saved.provider, publicId: saved.publicId, format: saved.format },
    mimeType: checked.mimeType,
  };
}

module.exports = { savePrivateChatImage, FOLDER };
