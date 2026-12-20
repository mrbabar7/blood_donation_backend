// GET /donors/respond-email/:requestId/:action
//
// Older request e-mails carried "Accept" / "Decline" links to this URL. It used to
// accept or reject the request right here, with no sign-in (anyone holding the link,
// or a mail scanner pre-fetching it, could change the request).
//
// Owner decision D-4 (20 Dec 2026): an e-mail link never changes a request. This
// page now only sends the user to the app, where they must be signed in and where
// the server checks their identity, their access to the request and its current
// state before any action. It does not read or write the database at all, so it
// reveals nothing about the request either.
const { COLORS, APP_NAME, requestLink } = require("../../email-sender/brand");

const esc = (v) =>
  String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

exports.respondFromEmail = async (req, res) => {
  const link = requestLink(req.params.requestId);
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex");
  res.status(200).type("html").send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(APP_NAME)}</title></head>
<body style="margin:0; font-family:Arial, sans-serif; background:#F5F7F8; color:#10261F;">
  <div style="max-width:480px; margin:48px auto; padding:32px 24px; background:#fff; border-radius:16px; text-align:center;">
    <h1 style="font-size:22px; margin:0 0 12px;">Open the app to respond</h1>
    <p style="font-size:15px; line-height:1.6; margin:0 0 24px;">
      For your safety, blood requests can only be answered inside the ${esc(APP_NAME)} app, after you sign in.
      Nothing has been changed by opening this link.
    </p>
    ${
      link
        ? `<a href="${esc(link)}" style="display:inline-block; background:${esc(COLORS.teal)}; color:#fff; padding:14px 26px; border-radius:12px; font-weight:700; text-decoration:none;">Open the request in the app</a>`
        : ""
    }
  </div>
</body></html>`);
};
