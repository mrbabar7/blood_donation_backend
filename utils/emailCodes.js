// Six-digit codes sent by email: sign-up verification, password reset and email change.
// A code belongs to one account, one purpose and one address, works once, lives five
// minutes, and is cancelled after five wrong tries.
const crypto = require("crypto");
const JWT_SECRET = require("../config/jwtSecret");
const EmailCode = require("../models/emailCodeModel");

const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const KEY = crypto.createHmac("sha256", JWT_SECRET).update("email-code").digest();

const newCode = () => crypto.randomInt(0, 1000000).toString().padStart(6, "0");

const hashCode = (userId, purpose, email, code) =>
  crypto.createHmac("sha256", KEY).update([userId, purpose, email, code].join("|")).digest("hex");

const sameHash = (a, b) => {
  const x = Buffer.from(String(a), "hex");
  const y = Buffer.from(String(b), "hex");
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** The address in lower case, or null when the value is not a plain email address. */
function cleanEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/** The code, or null when the value is not exactly six digits sent as text. */
function cleanCode(value) {
  if (typeof value !== "string") return null;
  const code = value.trim();
  return /^[0-9]{6}$/.test(code) ? code : null;
}

/** Stores a code, replacing the one that was waiting for the same purpose. */
async function storeCode({ userId, purpose, email, code }) {
  const write = () =>
    EmailCode.updateOne(
      { userId, purpose },
      {
        $set: {
          email,
          codeHash: hashCode(userId, purpose, email, code),
          attempts: 0,
          expiresAt: new Date(Date.now() + CODE_TTL_MS),
        },
      },
      { upsert: true },
    );
  try {
    await write();
  } catch (err) {
    if (err?.code !== 11000) throw err; // two first codes at the same moment: the later one wins
    await write();
  }
}

async function issueCode({ userId, purpose, email }) {
  const code = newCode();
  await storeCode({ userId, purpose, email, code });
  return code;
}

/**
 * Checks a code and uses it up.
 * -> { ok: true } | { ok: false, reason: "INVALID" | "ATTEMPTS_EXCEEDED" }
 */
async function useCode({ userId, purpose, email, code }) {
  const clean = cleanCode(code);
  if (!clean || !userId || !email) return { ok: false, reason: "INVALID" };

  // The try is counted before the comparison, so parallel guesses cannot pass the limit.
  const record = await EmailCode.findOneAndUpdate(
    { userId, purpose, email, attempts: { $lt: MAX_ATTEMPTS }, expiresAt: { $gt: new Date() } },
    { $inc: { attempts: 1 } },
    { returnDocument: "after" },
  );
  if (!record) {
    const spent = await EmailCode.exists({ userId, purpose, email, attempts: { $gte: MAX_ATTEMPTS }, expiresAt: { $gt: new Date() } });
    return { ok: false, reason: spent ? "ATTEMPTS_EXCEEDED" : "INVALID" };
  }

  const codeHash = hashCode(userId, purpose, email, clean);
  if (!sameHash(record.codeHash, codeHash))
    return { ok: false, reason: record.attempts >= MAX_ATTEMPTS ? "ATTEMPTS_EXCEEDED" : "INVALID" };

  // Deleting it is what uses it: of two equal requests, one wins.
  const used = await EmailCode.findOneAndDelete({ _id: record._id, codeHash });
  return used ? { ok: true } : { ok: false, reason: "INVALID" };
}

const dropCodes = (userId, purpose) => EmailCode.deleteMany({ userId, ...(purpose && { purpose }) });

module.exports = { CODE_TTL_MS, MAX_ATTEMPTS, newCode, cleanEmail, cleanCode, storeCode, issueCode, useCode, dropCodes };
