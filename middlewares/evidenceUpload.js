// One evidence file per request (multipart field "file"), kept in memory and checked
// by content before it is sent to private storage (services/requestLifecycle/evidenceStorage.js).
const multer = require("multer");
const { checkFile, EvidenceError, MAX_EVIDENCE_BYTES } = require("../services/requestLifecycle/evidenceStorage");

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_EVIDENCE_BYTES, files: 1 } }).single("file");

function evidenceUpload(req, res, next) {
  upload(req, res, (e) => {
    if (e) {
      const big = e.code === "LIMIT_FILE_SIZE";
      return res.status(big ? 413 : 400).json({ success: false, code: big ? "FILE_TOO_LARGE" : "BAD_FILE", message: big ? "Files can be up to 10 MB." : "The file could not be read." });
    }
    try {
      checkFile(req.file);
    } catch (err) {
      if (err instanceof EvidenceError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
      return next(err);
    }
    return next();
  });
}

module.exports = { evidenceUpload };
