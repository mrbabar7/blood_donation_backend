// Small AES-256-GCM helper used to keep secrets (e.g. the SMTP password saved from the
// admin dashboard) encrypted at rest in MongoDB. The key comes from EMAIL_SETTINGS_KEY, or —
// when that is not set — is derived from JWT_SECRET, so no new env var is required.
// Format: "v1:<iv>:<tag>:<ciphertext>" (all base64).
const crypto = require("crypto");

const keyMaterial = () => process.env.EMAIL_SETTINGS_KEY || process.env.JWT_SECRET || "";
const getKey = () => {
  const m = keyMaterial();
  if (!m) throw new Error("No encryption key available (set EMAIL_SETTINGS_KEY or JWT_SECRET).");
  return crypto.createHash("sha256").update(String(m)).digest();
};

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

function decrypt(payload) {
  if (!payload) return "";
  const [v, iv, tag, ct] = String(payload).split(":");
  if (v !== "v1" || !iv || !tag || !ct) throw new Error("Unsupported secret format.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]).toString("utf8");
}

// Returns "" instead of throwing when the key changed / the value is corrupt.
function safeDecrypt(payload) {
  try { return decrypt(payload); } catch (_) { return ""; }
}

module.exports = { encrypt, decrypt, safeDecrypt };
