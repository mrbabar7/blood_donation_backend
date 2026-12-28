// Hashing and checking the passwords of app accounts.
//
// bcrypt reads only the first 72 bytes and ignores the rest without a word. A longer password
// is therefore turned into its SHA-256 first, so every character counts. Passwords of up to 72
// bytes are hashed exactly as they always were, so no stored hash changes or stops working.
const crypto = require("crypto");
const bcrypt = require("bcrypt");

const BCRYPT_BYTES = 72;
const ROUNDS = 10;
// More than any password that can be set. It only limits the work one request can cause.
const MAX_CHECKED = 4096;

const isLong = (password) => Buffer.byteLength(password, "utf8") > BCRYPT_BYTES;
const digest = (password) => crypto.createHash("sha256").update(password, "utf8").digest("base64");

const hashPassword = (password) => bcrypt.hash(isLong(password) ? digest(password) : password, ROUNDS);

/** False, never an error, for a missing password, an account without one, or a value that is not text. */
async function checkPassword(password, hash) {
  if (typeof password !== "string" || !password || password.length > MAX_CHECKED || !hash) return false;
  if (!isLong(password)) return bcrypt.compare(password, hash);
  if (await bcrypt.compare(digest(password), hash)) return true;
  // Set before long passwords were digested. It isn't hashed again here: bcrypt cannot tell a
  // mistake after byte 72, and storing that mistake would lock the person out.
  return bcrypt.compare(password, hash);
}

module.exports = { hashPassword, checkPassword };
