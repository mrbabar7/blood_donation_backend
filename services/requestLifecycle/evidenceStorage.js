// Private storage for Admin case evidence (FD 13). Files are uploaded to Cloudinary
// as "authenticated" assets: no public URL works, and a file opens only through a
// short-lived signed link that the case service issues (and logs) for an allowed
// Admin. Accepted: JPG, PNG, WEBP and PDF up to 10 MB, checked by content, not name.
const crypto = require("crypto");

const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;
const TYPES = {
  "image/jpeg": { ext: "jpg", sig: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, resource: "image" },
  "image/png": { ext: "png", sig: (b) => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), resource: "image" },
  "image/webp": { ext: "webp", sig: (b) => b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP", resource: "image" },
  "application/pdf": { ext: "pdf", sig: (b) => b.toString("ascii", 0, 5) === "%PDF-", resource: "image" },
};

class EvidenceError extends Error {
  constructor(message, status = 400, code = "BAD_FILE") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Checks a multer memory file. Returns its type entry or throws EvidenceError. */
function checkFile(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || !file.buffer.length) throw new EvidenceError("Please choose a file.", 400, "FILE_REQUIRED");
  if (file.buffer.length > MAX_EVIDENCE_BYTES) throw new EvidenceError("Files can be up to 10 MB.", 413, "FILE_TOO_LARGE");
  const type = TYPES[String(file.mimetype || "").toLowerCase()];
  if (!type || !type.sig(file.buffer)) throw new EvidenceError("Please upload a JPG, PNG, WEBP or PDF file.", 400, "BAD_FILE_TYPE");
  return type;
}

function createCloudinaryEvidenceStorage() {
  const cloudinary = require("cloudinary").v2;
  const configure = () => {
    const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
    if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
      throw new EvidenceError("File storage is not available right now. Please try again later.", 503, "STORAGE_UNAVAILABLE");
    }
    cloudinary.config({ cloud_name: CLOUDINARY_CLOUD_NAME, api_key: CLOUDINARY_API_KEY, api_secret: CLOUDINARY_API_SECRET, secure: true });
    return cloudinary;
  };
  return {
    async save(file, folder) {
      const type = checkFile(file);
      const c = configure();
      const publicId = crypto.randomBytes(16).toString("hex");
      await new Promise((resolve, reject) => {
        const up = c.uploader.upload_stream(
          { folder: `case_evidence/${folder}`, public_id: publicId, type: "authenticated", resource_type: type.resource, format: type.ext, overwrite: false },
          (e, r) => (e ? reject(e) : resolve(r)),
        );
        up.end(file.buffer);
      });
      return {
        mimeType: String(file.mimetype).toLowerCase(),
        bytes: file.buffer.length,
        storage: { provider: "cloudinary", publicId: `case_evidence/${folder}/${publicId}`, format: type.ext },
      };
    },
    async signedUrl(s, ttlSeconds) {
      const c = configure();
      return c.utils.private_download_url(s.publicId, s.format, {
        type: "authenticated",
        resource_type: "image",
        expires_at: Math.floor(Date.now() / 1000) + ttlSeconds,
      });
    },
    async remove(s) {
      const c = configure();
      await c.uploader.destroy(s.publicId, { type: "authenticated", resource_type: "image", invalidate: true });
    },
  };
}

module.exports = { createCloudinaryEvidenceStorage, checkFile, EvidenceError, MAX_EVIDENCE_BYTES };
