const User = require("../models/userMode");
const { ChatFlag, ChatRule } = require("../models/chatModerationModels");
const { createNotification } = require("../controllers/notificationController");
const { emitToAdmins, emitToUser } = require("./socketService");

// Automatic "emergency use only" watchdog for donor <-> seeker chat. It NEVER blocks or delays a
// message: scanning runs after the message was saved and delivered, and every failure is swallowed.
// What it does: record a flag for staff to review, and (optionally) warn / temporarily mute repeat offenders.

const PATTERNS = {
  phone: { re: /(?:\+?\d[\s().-]?){10,14}\d/, reason: "phone_number", severity: "low" },
  link: { re: /(https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(com|pk|net|org|io|me|co|xyz)\b/i, reason: "external_link", severity: "medium" },
  social: { re: /\b(whats?\s?app|wa\.me|snap\s?chat|insta(gram)?|facebook|fb\s?id|telegram|tik\s?tok|imo|messenger)\b|(^|\s)@[a-z0-9_.]{3,}/i, reason: "social_contact", severity: "medium" },
  money: { re: /\b(easy\s?paisa|jazz\s?cash|sada\s?pay|nayapay|account\s?(number|no)|iban|send\s+(me\s+)?(some\s+)?money|pay\s?ment|paisay|paise|rupees?|rs\.?\s?\d{2,})\b/i, reason: "money_request", severity: "high" },
  profanity: {
    re: /\b(fuck\w*|shit\w*|bitch\w*|bastard|asshole|idiot|stupid|slut|whore|harami\w*|kameen[ae]\w*|kutta|kutti|gandu|chutiy\w*|bhen\s?chod|madar\s?chod|bc|mc|lanat)\b/i,
    reason: "abusive_language", severity: "high",
  },
  personal: {
    re: /\b(i\s+love\s+you|love\s+you|miss\s+you|girl\s?friend|boy\s?friend|date\s+with|marry\s+me|marriage|shaadi|rishta|dinner|movie|selfie|pic\s+bhej\w*|photo\s+bhej\w*|sexy|cute|handsome|beautiful|hot\s+girl|dosti|friendship|pyar|mohabbat|meri\s+jaan|jaanu|good\s+morning|good\s+night|kya\s+kar\s+(rahe|rahi)|single\s+ho)\b/i,
    reason: "personal_chat", severity: "medium",
  },
};
const RANK = { low: 1, medium: 2, high: 3 };

let cache = { at: 0, rules: null };
async function getRules() {
  if (cache.rules && Date.now() - cache.at < 15000) return cache.rules;
  let doc = await ChatRule.findOne().lean();
  if (!doc) doc = (await ChatRule.create({})).toObject();
  cache = { at: Date.now(), rules: doc };
  return doc;
}
function clearRulesCache() { cache = { at: 0, rules: null }; }

function scanText(text, rules) {
  const reasons = [];
  let severity = "low";
  const hit = (reason, sev) => { if (!reasons.includes(reason)) reasons.push(reason); if (RANK[sev] > RANK[severity]) severity = sev; };
  const t = String(text || "");
  if (!t.trim()) return { reasons, severity };
  if (rules.detectPhoneNumbers && PATTERNS.phone.re.test(t)) hit(PATTERNS.phone.reason, PATTERNS.phone.severity);
  if (rules.detectLinks && PATTERNS.link.re.test(t)) hit(PATTERNS.link.reason, PATTERNS.link.severity);
  if (rules.detectSocialHandles && PATTERNS.social.re.test(t)) hit(PATTERNS.social.reason, PATTERNS.social.severity);
  if (rules.detectMoneyRequests && PATTERNS.money.re.test(t)) hit(PATTERNS.money.reason, PATTERNS.money.severity);
  if (rules.detectProfanity && PATTERNS.profanity.re.test(t)) hit(PATTERNS.profanity.reason, PATTERNS.profanity.severity);
  if (rules.detectPersonalChat && PATTERNS.personal.re.test(t)) hit(PATTERNS.personal.reason, PATTERNS.personal.severity);
  const lower = t.toLowerCase();
  if ((rules.customKeywords || []).some((k) => k && lower.includes(String(k).toLowerCase()))) hit("custom_keyword", "medium");
  return { reasons, severity };
}

// Called (fire-and-forget) right after a chat message is saved.
async function scanAndFlag({ message, senderId, receiverId, requestId }) {
  try {
    const rules = await getRules();
    if (!rules.enabled) return;
    const { reasons, severity } = scanText(message.text, rules);
    if (reasons.length === 0) return;

    const flag = await ChatFlag.create({ messageId: message._id, requestId, senderId, receiverId, text: message.text, reasons, severity, source: "auto" });
    emitToAdmins("chat:flag", { flagId: String(flag._id), requestId: String(requestId), senderId: String(senderId), reasons, severity });

    // Escalation over the last 30 days (dismissed flags don't count against the user).
    const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const count = await ChatFlag.countDocuments({ senderId, status: { $ne: "dismissed" }, createdAt: { $gte: since } });

    if (rules.autoWarnAtFlags > 0 && count === rules.autoWarnAtFlags) {
      await User.updateOne({ _id: senderId }, { $inc: { chatWarnings: 1 } });
      await createNotification({ userId: senderId, title: "Please keep chats to the emergency", message: rules.warningMessage, link: "/(tabs)/home", emailCopy: false });
    }
    if (rules.autoMuteAtFlags > 0 && count >= rules.autoMuteAtFlags) {
      const sender = await User.findById(senderId).select("chatMutedUntil");
      if (sender && !(sender.chatMutedUntil && sender.chatMutedUntil > new Date())) {
        const until = new Date(Date.now() + rules.autoMuteHours * 3600 * 1000);
        await User.updateOne({ _id: senderId }, { $set: { chatMutedUntil: until, chatMuteReason: "Automatic: repeated policy violations in chat" } });
        await createNotification({ userId: senderId, title: "Chat temporarily restricted", message: `Your chat access is paused for ${rules.autoMuteHours} hours because of repeated messages outside the emergency purpose.`, link: "/help-center", emailCopy: false });
        emitToUser(senderId, "chat_restricted", { until });
        emitToAdmins("chat:auto_muted", { userId: String(senderId), until });
      }
    }
  } catch (err) {
    console.error("chat moderation scan failed:", err.message);
  }
}

module.exports = { scanAndFlag, scanText, getRules, clearRulesCache, PATTERNS };
