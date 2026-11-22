// Additional emails added with the admin-dashboard upgrade:
//   - review moderation results for customers (approved / rejected / team reply)
//   - alert + test emails for staff
// Same contract as templates.js: (data, lang) -> { subject, preheader, body }.
const { APP_NAME, APP_URL, COLORS, esc, heading, para, badge, button, infoCard, notice } = require("./brand");

const pick = (lang, en, ur) => (lang === "ur" ? ur : en);
const hello = (lang, name) => pick(lang, `Hello ${esc(name || "there")},`, `السلام علیکم ${esc(name || "محترم صارف")}،`);
const quote = (text, color = COLORS.indigo) =>
  `<div dir="auto" style="margin:6px 0 20px; padding:16px 18px; background:${COLORS.bg}; border:1px solid ${COLORS.border}; border-left:4px solid ${color}; border-radius:10px; font-size:15px; line-height:1.7; color:${COLORS.ink}; white-space:pre-wrap;">${esc(text)}</div>`;

const reviewApproved = ({ name, rating, comment }, lang) => ({
  subject: pick(lang, `⭐ ${APP_NAME} – Your review is now live`, `⭐ ${APP_NAME} – آپ کا تبصرہ شائع ہو گیا`),
  preheader: pick(lang, "Thank you for sharing your experience.", "اپنا تجربہ شیئر کرنے کا شکریہ۔"),
  body: [
    badge(pick(lang, "REVIEW PUBLISHED", "تبصرہ شائع"), COLORS.success),
    heading(pick(lang, "Thank you for your review", "آپ کے تبصرے کا شکریہ"), lang),
    para(hello(lang, name), lang, `font-weight:700; color:${COLORS.ink};`),
    para(pick(lang, "Our team approved your review and it is now visible to everyone in the app.", "ہماری ٹیم نے آپ کا تبصرہ منظور کر لیا ہے اور اب یہ ایپ میں سب کو نظر آ رہا ہے۔"), lang),
    rating ? infoCard([[pick(lang, "Rating", "ریٹنگ"), `${rating} / 5`, true]], lang, COLORS.success) : "",
    comment ? quote(comment, COLORS.success) : "",
    button(APP_URL, pick(lang, `Open ${APP_NAME}`, `${APP_NAME} کھولیں`), { lang }),
  ].join(""),
});

const reviewRejected = ({ name, reason }, lang) => ({
  subject: pick(lang, `${APP_NAME} – About your review`, `${APP_NAME} – آپ کے تبصرے کے بارے میں`),
  preheader: pick(lang, "Your review could not be published.", "آپ کا تبصرہ شائع نہیں کیا جا سکا۔"),
  body: [
    badge(pick(lang, "REVIEW NOT PUBLISHED", "تبصرہ شائع نہیں ہوا"), COLORS.amber),
    heading(pick(lang, "We couldn't publish your review", "ہم آپ کا تبصرہ شائع نہیں کر سکے"), lang),
    para(hello(lang, name), lang, `font-weight:700; color:${COLORS.ink};`),
    para(pick(lang, "Thank you for taking the time to write to us. Unfortunately your review doesn't meet our community guidelines, so it isn't visible to others.", "ہمیں لکھنے کے لیے وقت نکالنے کا شکریہ۔ بدقسمتی سے آپ کا تبصرہ ہماری کمیونٹی گائیڈ لائنز پر پورا نہیں اترتا، اس لیے یہ دوسروں کو نظر نہیں آ رہا۔"), lang),
    reason ? infoCard([[pick(lang, "Reason", "وجہ"), reason]], lang, COLORS.amber) : "",
    notice(pick(lang, "You can edit your review in the app and submit it again.", "آپ ایپ میں اپنا تبصرہ ایڈٹ کر کے دوبارہ بھیج سکتے ہیں۔"), "info", lang),
    button(APP_URL, pick(lang, `Open ${APP_NAME}`, `${APP_NAME} کھولیں`), { lang, color: COLORS.indigo }),
  ].join(""),
});

const reviewReply = ({ name, reply, comment, agent }, lang) => ({
  subject: pick(lang, `💬 ${APP_NAME} – The team replied to your review`, `💬 ${APP_NAME} – ٹیم نے آپ کے تبصرے کا جواب دیا`),
  preheader: String(reply || "").slice(0, 90),
  body: [
    badge(pick(lang, "TEAM REPLY", "ٹیم کا جواب"), COLORS.indigo),
    heading(pick(lang, "We replied to your review", "ہم نے آپ کے تبصرے کا جواب دیا"), lang),
    para(hello(lang, name), lang, `font-weight:700; color:${COLORS.ink};`),
    comment ? para(pick(lang, "Your review:", "آپ کا تبصرہ:"), lang, "margin-bottom:6px; font-size:13px;") : "",
    comment ? quote(comment, COLORS.border) : "",
    para(pick(lang, "Our reply:", "ہمارا جواب:"), lang, "margin-bottom:6px; font-size:13px;"),
    quote(reply, COLORS.indigo),
    agent ? para(pick(lang, `— ${esc(agent)}, ${APP_NAME} team`, `— ${esc(agent)}، ${APP_NAME} ٹیم`), lang, "font-size:13px;") : "",
    button(APP_URL, pick(lang, "See it in the app", "ایپ میں دیکھیں"), { lang }),
  ].join(""),
});

const SEVERITY = { info: COLORS.indigo, success: COLORS.success, warning: COLORS.amber, critical: COLORS.coral };
// Staff-facing (English only).
const adminAlert = ({ title, message, link, severity = "info", category, count }, lang) => {
  const color = SEVERITY[severity] || COLORS.indigo;
  return {
    subject: `${severity === "critical" ? "🚨" : "🔔"} [${APP_NAME} admin] ${title}`,
    preheader: String(message || title || "").slice(0, 100),
    body: [
      badge(String(category || "alert").toUpperCase(), color),
      heading(esc(title), "en"),
      message ? quote(message, color) : "",
      count && Number(count) > 1 ? para(`${esc(count)} similar events happened since the last email.`, "en", "font-size:13px;") : "",
      link ? button(link, "Open in dashboard", { color }) : "",
      notice("You receive this because admin email alerts are enabled. Change this in the dashboard under Notifications › Preferences.", "info", "en"),
    ].join(""),
  };
};

const adminTest = ({ admin }, lang) => ({
  subject: `✅ ${APP_NAME} – SMTP test email`,
  preheader: "Your email settings work.",
  body: [
    badge("SMTP TEST", COLORS.success),
    heading("Your email settings work", "en"),
    para(`This is a test message${admin ? ` requested by <strong>${esc(admin)}</strong>` : ""}. If you can read this, the SMTP details saved in the dashboard are valid and emails can be delivered.`, "en"),
  ].join(""),
});

module.exports = { reviewApproved, reviewRejected, reviewReply, adminAlert, adminTest };
