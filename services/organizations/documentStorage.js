// Private storage for organization verification documents (licences, registration
// proof, CNIC images, authorization letters).
//
// Files go to Cloudinary as "authenticated" assets: no public URL works, and a file
// opens only through a short-lived signed link that the server issues to an allowed
// person (the applicant now; Admin reviewers from F2). Each link is logged.
// Accepted: PDF, JPG, PNG and WEBP up to 10 MB, checked by the file's content, not
// its name or declared type alone.
//
// Tests replace the driver with an in-memory one (setDocumentStorage).
const crypto = require("crypto");

const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const LINK_TTL_SECONDS = 5 * 60;
const FOLDER = "organization_documents";

const TYPES = {
  "application/pdf": { ext: "pdf", sig: (b) => b.length > 5 && b.toString("ascii", 0, 5) === "%PDF-" },
  "image/jpeg": { ext: "jpg", sig: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/png": { ext: "png", sig: (b) => b.length > 8 && b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  "image/webp": { ext: "webp", sig: (b) => b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP" },
};

class DocumentError extends Error {
  constructor(message, status = 400, code = "BAD_FILE") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Checks a multer memory file. Returns { mimeType, ext } or throws DocumentError. */
function checkDocumentFile(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || !file.buffer.length) throw new DocumentError("Please choose a file.", 400, "FILE_REQUIRED");
  if (file.buffer.length > MAX_DOCUMENT_BYTES) throw new DocumentError("Files can be up to 10 MB.", 413, "FILE_TOO_LARGE");
  const mimeType = String(file.mimetype || "").toLowerCase();
  const type = TYPES[mimeType];
  if (!type || !type.sig(file.buffer)) throw new DocumentError("Please upload a PDF, JPG, PNG or WEBP file.", 400, "BAD_FILE_TYPE");
  return { mimeType, ext: type.ext };
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function createCloudinaryDocumentStorage() {
  const cloudinary = require("cloudinary").v2;
  const configure = () => {
    const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
    if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
      throw new DocumentError("Document upload isn't available right now. Please try again later.", 503, "STORAGE_UNAVAILABLE");
    }
    cloudinary.config({ cloud_name: CLOUDINARY_CLOUD_NAME, api_key: CLOUDINARY_API_KEY, api_secret: CLOUDINARY_API_SECRET, secure: true });
    return cloudinary;
  };
  return {
    provider: "cloudinary",
    async save(file, { ext, folder = FOLDER }) {
      const c = configure();
      const id = crypto.randomBytes(16).toString("hex");
      await new Promise((resolve, reject) => {
        const up = c.uploader.upload_stream(
          // resource_type "image" also stores PDFs; "authenticated" makes every URL need a signature.
          { folder, public_id: id, type: "authenticated", resource_type: "image", format: ext, overwrite: false },
          // 400 is about the file itself (damaged, or not a real picture), so sending it again can't help.
          (e, r) => (e ? reject(e.http_code === 400 ? new DocumentError("This file can't be read. It may be damaged. Please choose another file.", 400, "BAD_FILE") : e) : resolve(r)),
        );
        up.end(file.buffer);
      });
      return { provider: "cloudinary", publicId: `${folder}/${id}`, format: ext };
    },
    async signedUrl(storage, ttlSeconds = LINK_TTL_SECONDS) {
      const c = configure();
      return c.utils.private_download_url(storage.publicId, storage.format, {
        type: "authenticated",
        resource_type: "image",
        expires_at: Math.floor(Date.now() / 1000) + ttlSeconds,
      });
    },
    /** The file's bytes, fetched server-side through a 60-second signed link. */
    async read(storage) {
      const c = configure();
      const url = c.utils.private_download_url(storage.publicId, storage.format, {
        type: "authenticated",
        resource_type: "image",
        expires_at: Math.floor(Date.now() / 1000) + 60,
      });
      const res = await fetch(url);
      if (!res.ok) throw new DocumentError("The document couldn't be loaded.", 502, "STORAGE_READ_FAILED");
      return Buffer.from(await res.arrayBuffer());
    },
    async remove(storage) {
      const c = configure();
      return c.uploader.destroy(storage.publicId, { type: "authenticated", resource_type: "image", invalidate: true });
    },
  };
}

/** In-memory driver for tests: keeps files in a Map and issues fake signed links. */
function createMemoryDocumentStorage() {
  const files = new Map();
  return {
    provider: "memory",
    files,
    async save(file, { ext, folder = FOLDER }) {
      const publicId = `${folder}/${crypto.randomBytes(8).toString("hex")}`;
      files.set(publicId, Buffer.from(file.buffer));
      return { provider: "memory", publicId, format: ext };
    },
    async signedUrl(storage, ttlSeconds = LINK_TTL_SECONDS) {
      if (!files.has(storage.publicId)) throw new DocumentError("File not found.", 404, "NOT_FOUND");
      return `memory://${storage.publicId}.${storage.format}?expires=${ttlSeconds}`;
    },
    async read(storage) {
      const b = files.get(storage.publicId);
      if (!b) throw new DocumentError("File not found.", 404, "NOT_FOUND");
      return Buffer.from(b);
    },
    async remove(storage) {
      files.delete(storage.publicId);
    },
  };
}

let driver = null;
function getDocumentStorage() {
  if (!driver) driver = createCloudinaryDocumentStorage();
  return driver;
}
function setDocumentStorage(d) {
  driver = d;
}

module.exports = {
  MAX_DOCUMENT_BYTES,
  LINK_TTL_SECONDS,
  DocumentError,
  checkDocumentFile,
  sha256,
  createCloudinaryDocumentStorage,
  createMemoryDocumentStorage,
  getDocumentStorage,
  setDocumentStorage,
};
