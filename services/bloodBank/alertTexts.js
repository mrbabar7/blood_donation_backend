// What people read when something happens to a blood bank request, in English and Urdu.
//
// These show on lock screens, so they never carry a name, phone number, hospital, message or
// the collection code: only the blood, the bank and what to do next.
// `t` = { blood, units, bank, number, until }
const MONTHS = {
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  ur: ["جنوری", "فروری", "مارچ", "اپریل", "مئی", "جون", "جولائی", "اگست", "ستمبر", "اکتوبر", "نومبر", "دسمبر"],
};
// Keeps "O+" and "6:30 PM" readable inside right-to-left text.
const ltr = (s) => `\u2066${s}\u2069`;

/** A moment in Pakistan time: "6:30 PM, 26 Dec". */
function when(date, lang) {
  if (!date) return "";
  const d = new Date(+new Date(date) + 5 * 3600 * 1000);
  const h = d.getUTCHours();
  const time = `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  return lang === "ur" ? `${d.getUTCDate()} ${MONTHS.ur[d.getUTCMonth()]}، ${ltr(time)}` : `${time}, ${d.getUTCDate()} ${MONTHS.en[d.getUTCMonth()]}`;
}

const bags = (n) => `${n} bag${n === 1 ? "" : "s"}`;

const TEXTS = {
  staff: {
    new_urgent: { en: ["Urgent blood request", (t) => `${bags(t.units)} of ${t.blood}, ${t.number}. Open it to answer.`], ur: ["خون کی فوری درخواست", (t) => `${t.blood} کے ${t.units} بیگ، ${t.number}۔ جواب دینے کے لیے کھولیں۔`] },
    new_planned: { en: ["New blood request", (t) => `${bags(t.units)} of ${t.blood}, ${t.number}. Open it to answer.`], ur: ["خون کی نئی درخواست", (t) => `${t.blood} کے ${t.units} بیگ، ${t.number}۔ جواب دینے کے لیے کھولیں۔`] },
    still_waiting: { en: ["Urgent request still waiting", (t) => `${t.number} for ${t.blood} has no answer yet.`], ur: ["فوری درخواست اب بھی منتظر ہے", (t) => `${t.number} (${t.blood}) کا ابھی تک جواب نہیں دیا گیا۔`] },
    answered: { en: ["Your question was answered", (t) => `Open ${t.number} to read the answer.`], ur: ["آپ کے سوال کا جواب آ گیا", (t) => `جواب پڑھنے کے لیے ${t.number} کھولیں۔`] },
    cancelled: { en: ["Request cancelled", (t) => `${t.number} for ${t.blood} is no longer needed.`], ur: ["درخواست منسوخ ہو گئی", (t) => `${t.number} (${t.blood}) کی اب ضرورت نہیں۔`] },
    cancelled_held: { en: ["Reservation cancelled", (t) => `${t.number} is no longer needed. Its ${t.blood} bags are back in your stock.`], ur: ["ریزرویشن منسوخ ہو گئی", (t) => `${t.number} کی اب ضرورت نہیں۔ ${t.blood} کے بیگ واپس اسٹاک میں ہیں۔`] },
    contact_changed: { en: ["Contact details changed", (t) => `Check ${t.number} before you call.`], ur: ["رابطے کی تفصیل بدل گئی", (t) => `کال کرنے سے پہلے ${t.number} دیکھ لیں۔`] },
    missed: { en: ["A request closed without an answer", (t) => `${t.number} for ${t.blood} ran out of time.`], ur: ["ایک درخواست بغیر جواب بند ہو گئی", (t) => `${t.number} (${t.blood}) کا وقت ختم ہو گیا۔`] },
    not_collected: { en: ["Blood was not collected", (t) => `The time for ${t.number} has ended. Please put its ${t.blood} bags back in stock.`], ur: ["خون وصول نہیں کیا گیا", (t) => `${t.number} کا وقت ختم ہو گیا۔ ${t.blood} کے بیگ واپس اسٹاک میں رکھیں۔`] },
  },
  requester: {
    question: { en: ["The blood bank has a question", (t) => `Answer ${t.bank} so they can continue.`], ur: ["بلڈ بینک کا ایک سوال ہے", (t) => `${t.bank} کو جواب دیں تاکہ وہ آگے بڑھ سکیں۔`] },
    held: { en: ["Blood is held for you", (t) => `${bags(t.units)} of ${t.blood} at ${t.bank} until ${t.until}. Wait for "Ready" before you collect.`], ur: ["آپ کے لیے خون محفوظ کر لیا گیا", (t) => `${t.bank} میں ${t.blood} کے ${t.units} بیگ، ${t.until} تک۔ وصول کرنے سے پہلے "تیار" ہونے کا انتظار کریں۔`] },
    ready: { en: ["Your blood is ready to collect", (t) => `Collect it from ${t.bank} before ${t.until}. Open the app for your code.`], ur: ["آپ کا خون وصولی کے لیے تیار ہے", (t) => `${t.until} سے پہلے ${t.bank} سے وصول کریں۔ کوڈ کے لیے ایپ کھولیں۔`] },
    collect_soon: { en: ["Your blood is held until soon", (t) => `${t.bank} holds it until ${t.until}. Call them if you need more time.`], ur: ["خون محفوظ رہنے کا وقت ختم ہونے والا ہے", (t) => `${t.bank} اسے ${t.until} تک رکھے گا۔ مزید وقت چاہیے تو انہیں کال کریں۔`] },
    bags_changed: { en: ["Your reservation changed", (t) => `${t.bank} now holds ${bags(t.units)} of ${t.blood}. Open it to see the status.`], ur: ["آپ کی ریزرویشن میں تبدیلی", (t) => `${t.bank} نے اب ${t.blood} کے ${t.units} بیگ رکھے ہیں۔ تفصیل کے لیے کھولیں۔`] },
    extended: { en: ["You have more time", (t) => `${t.bank} holds your blood until ${t.until}.`], ur: ["آپ کو مزید وقت مل گیا", (t) => `${t.bank} آپ کا خون ${t.until} تک رکھے گا۔`] },
    collected: { en: ["Blood collected", (t) => `${bags(t.units)} of ${t.blood} from ${t.bank}. If this wasn't you, call the bank.`], ur: ["خون وصول کر لیا گیا", (t) => `${t.bank} سے ${t.blood} کے ${t.units} بیگ۔ اگر یہ آپ نہیں تھے تو بینک کو کال کریں۔`] },
    try_others: { en: ["No answer yet", (t) => `Nothing is held at ${t.bank}. Call them, or try another bank or a donor.`], ur: ["ابھی تک جواب نہیں آیا", (t) => `${t.bank} میں کچھ محفوظ نہیں کیا گیا۔ انہیں کال کریں، یا کسی اور بینک یا ڈونر سے رابطہ کریں۔`] },
    declined: { en: ["The bank can't provide the blood", (t) => `Open the request to see why ${t.bank} said no, and try another bank or a donor.`], ur: ["بینک خون فراہم نہیں کر سکتا", (t) => `${t.bank} کے انکار کی وجہ دیکھنے کے لیے درخواست کھولیں، اور کسی اور بینک یا ڈونر سے رابطہ کریں۔`] },
    not_held_any_more: { en: ["Your blood is no longer held", (t) => `${t.bank} had to cancel. Open the request to see why, and call them or try another bank.`], ur: ["آپ کا خون اب محفوظ نہیں", (t) => `${t.bank} کو منسوخ کرنا پڑا۔ وجہ دیکھنے کے لیے درخواست کھولیں، انہیں کال کریں یا کسی اور بینک سے رابطہ کریں۔`] },
    not_answered: { en: ["The bank did not answer", (t) => `Your request to ${t.bank} closed and nothing was held. Try another bank or a donor.`], ur: ["بینک نے جواب نہیں دیا", (t) => `${t.bank} کو آپ کی درخواست بند ہو گئی اور کچھ محفوظ نہیں کیا گیا۔ کسی اور بینک یا ڈونر سے رابطہ کریں۔`] },
    no_reply: { en: ["Your request closed", (t) => `${t.bank} was waiting for your answer. You can send a new request.`], ur: ["آپ کی درخواست بند ہو گئی", (t) => `${t.bank} آپ کے جواب کا منتظر تھا۔ آپ نئی درخواست بھیج سکتے ہیں۔`] },
    not_collected: { en: ["Your blood is no longer held", (t) => `The time to collect it from ${t.bank} has ended. You can ask again.`], ur: ["آپ کا خون اب محفوظ نہیں", (t) => `${t.bank} سے وصول کرنے کا وقت ختم ہو گیا۔ آپ دوبارہ درخواست کر سکتے ہیں۔`] },
    bank_unavailable: { en: ["This blood bank is not available", (t) => `${t.bank} can't take requests right now. Try another bank or a donor.`], ur: ["یہ بلڈ بینک دستیاب نہیں", (t) => `${t.bank} اس وقت درخواستیں نہیں لے سکتا۔ کسی اور بینک یا ڈونر سے رابطہ کریں۔`] },
  },
};

/** { title, message } of an alert about request `r`. */
function textOf(side, event, r, lang = "en") {
  const l = lang === "ur" ? "ur" : "en";
  const mark = l === "ur" ? ltr : (s) => s;
  const units = event === "collected" ? r.collectedUnits : r.heldUnits || r.units;
  const [title, body] = TEXTS[side][event][l];
  return { title, message: body({ blood: mark(r.bloodGroup), units, bank: r.bankName, number: mark(r.number), until: when(r.holdUntil, l) }) };
}

module.exports = { TEXTS, textOf, when };
