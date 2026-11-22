const path = require("path");
const nodemailer = require("nodemailer");
require("dotenv").config();
const { APP_NAME } = require("./brand");

// One pooled SMTP connection for the whole process (previously a new
// transporter + TCP/TLS handshake was created for every single email).
// The SMTP details come from emailConfig: the ones saved in the admin dashboard
// (Email center) when enabled, otherwise the EMAIL_* values in .env — the exact
// behaviour the app already had. The transporter is rebuilt automatically when
// the configuration changes.
const emailConfig = require("./emailConfig");

let _transporter = null;
let _signature = "";

const buildTransport = (cfg) =>
  nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: !!cfg.secure,
    pool: true,
    maxConnections: 3,
    maxMessages: 100,
    auth: { user: cfg.user, pass: cfg.pass },
    tls: {
      // Same as before (self-signed / mismatched cert tolerated) unless "strict TLS" is on.
      rejectUnauthorized: !!cfg.tlsStrict,
    },
  });

const getTransporter = () => {
  const cfg = emailConfig.resolveSync();
  const sig = [cfg.source, cfg.host, cfg.port, cfg.secure, cfg.user, cfg.pass, cfg.tlsStrict].join("|");
  if (_transporter && sig === _signature) return { transporter: _transporter, cfg };
  try { if (_transporter && typeof _transporter.close === "function") _transporter.close(); } catch (_) {}
  _transporter = buildTransport(cfg);
  _signature = sig;
  return { transporter: _transporter, cfg };
};

// Records the outcome (metadata only) in the dashboard's delivery log. Never throws.
const logDelivery = (entry) => {
  try {
    require("../models/emailLogModel").create(entry).catch(() => {});
  } catch (_) {}
};

// Crude but safe plain-text alternative (improves spam score and helps
// clients that don't render HTML).
const htmlToText = (html) =>
  String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<(br|\/p|\/div|\/tr|\/h1|\/h2|\/h3)\s*\/?>/gi, "\n")
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const LOGO_PATH = path.join(__dirname, "assets", "logo-white.png");

const sendingEmail = async (email, subject, htmlContent, opts = {}) => {
  if (!email) {
    throw new Error("No recipient email provided to sendingEmail function");
  }
  console.log("Attempting to send email to:", email);

  await emailConfig.ensureFresh();
  const { transporter, cfg } = getTransporter();

  const fromAddress = cfg.fromEmail || cfg.user;
  const mailOptions = {
    from: `"${(cfg.fromName || APP_NAME).replace(/"/g, "")}" <${fromAddress}>`,
    to: email,
    subject: subject,
    html: htmlContent,
    text: htmlToText(htmlContent),
  };
  const replyTo = opts.replyTo || cfg.replyTo;
  if (replyTo) mailOptions.replyTo = replyTo;
  // The branded header references the logo as cid:brandlogo.
  if (String(htmlContent).includes("cid:brandlogo")) {
    mailOptions.attachments = [
      { filename: "logo.png", path: LOGO_PATH, cid: "brandlogo", contentDisposition: "inline" },
    ];
  }

  try {
    const info = await transporter.sendMail(mailOptions);
    console.log(`✅ Email Sent [${subject}]:`, info.response);
    logDelivery({ to: String(email).slice(0, 320), subject: String(subject).slice(0, 300), template: opts.template || "", status: "sent", messageId: info.messageId || "", source: cfg.source });
    return info;
  } catch (error) {
    console.error("❌ Email Error Details:", error);
    logDelivery({ to: String(email).slice(0, 320), subject: String(subject).slice(0, 300), template: opts.template || "", status: "failed", error: String((error && error.message) || error).slice(0, 500), source: cfg.source });
    throw error;
  }
};

// Verifies SMTP details WITHOUT touching the live transporter (used by the dashboard "Test connection").
const verifyConfig = async (cfg) => {
  const t = buildTransport(cfg);
  try {
    await t.verify();
  } finally {
    try { t.close(); } catch (_) {}
  }
};

// Sends one message through an arbitrary config (dashboard "Send test email").
const sendWithConfig = async (cfg, { to, subject, html }) => {
  const t = buildTransport(cfg);
  try {
    const mail = {
      from: `"${(cfg.fromName || APP_NAME).replace(/"/g, "")}" <${cfg.fromEmail || cfg.user}>`,
      to, subject, html, text: htmlToText(html),
    };
    if (cfg.replyTo) mail.replyTo = cfg.replyTo;
    if (String(html).includes("cid:brandlogo")) {
      mail.attachments = [{ filename: "logo.png", path: LOGO_PATH, cid: "brandlogo", contentDisposition: "inline" }];
    }
    const info = await t.sendMail(mail);
    logDelivery({ to: String(to).slice(0, 320), subject: String(subject).slice(0, 300), template: "test", status: "sent", messageId: info.messageId || "", source: cfg.source });
    return info;
  } catch (error) {
    logDelivery({ to: String(to).slice(0, 320), subject: String(subject).slice(0, 300), template: "test", status: "failed", error: String((error && error.message) || error).slice(0, 500), source: cfg.source });
    throw error;
  } finally {
    try { t.close(); } catch (_) {}
  }
};

// ---------------------------------------------------------------------------
// Background sending for "activity" emails (notifications, confirmations).
// - never throws and never blocks the request that triggered it
// - runs one email at a time with a short gap, so a broadcast to hundreds of
//   donors can't hammer the SMTP server or trip its rate limits
// ---------------------------------------------------------------------------
const GAP_MS = Number(process.env.EMAIL_QUEUE_GAP_MS || 250);
const MAX_QUEUE = Number(process.env.EMAIL_QUEUE_MAX || 5000);
const queue = [];
let running = false;

const pump = async () => {
  if (running) return;
  running = true;
  while (queue.length) {
    const job = queue.shift();
    try {
      await sendingEmail(job.to, job.subject, job.html, job.opts);
    } catch (err) {
      console.error(`[email-queue] failed for ${job.to} [${job.subject}]:`, err && err.message);
    }
    if (queue.length) await new Promise((r) => setTimeout(r, GAP_MS));
  }
  running = false;
};

const queueEmail = (to, subject, html, opts = {}) => {
  try {
    if (!to) return false;
    if (queue.length >= MAX_QUEUE) {
      console.warn("[email-queue] full — dropping email to", to);
      return false;
    }
    queue.push({ to, subject, html, opts });
    setImmediate(pump);
    return true;
  } catch (err) {
    console.error("[email-queue] enqueue error:", err && err.message);
    return false;
  }
};

module.exports = { sendingEmail, queueEmail, htmlToText, verifyConfig, sendWithConfig, buildTransport };
