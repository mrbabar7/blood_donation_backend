// Sends one push through Firebase, for calls and for chat. A passing failure is tried again;
// a token that Google no longer knows is reported to `onDead`. Never throws, and never logs
// what a push says.
const DEAD = ["messaging/registration-token-not-registered", "messaging/invalid-registration-token"];
const PASSING = /unavailable|internal-error|timeout|network|quota|rate-exceeded/i;

const viaFirebase = (message) => {
  const { messaging } = require("../config/firebaseAdmin");
  if (!messaging) throw new Error("Firebase is not configured");
  return messaging.send(message);
};

/** `retries`: the waits (ms) before each new attempt. True when Google accepted the push. */
async function deliver(message, { send = viaFirebase, retries = [500], onDead, label = "push" } = {}) {
  if (!message.token) return false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await send(message);
      return true;
    } catch (err) {
      const code = String((err && (err.code || (err.errorInfo && err.errorInfo.code) || err.message)) || "unknown");
      if (DEAD.includes(code)) {
        if (onDead) await Promise.resolve(onDead(message.token)).catch(() => {});
        return false;
      }
      if (attempt >= retries.length || !PASSING.test(code)) {
        console.error(`${label} failed:`, code);
        return false;
      }
      await new Promise((r) => setTimeout(r, retries[attempt]));
    }
  }
}

module.exports = { deliver, viaFirebase };
