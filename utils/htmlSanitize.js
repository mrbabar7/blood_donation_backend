// Strict allow-list sanitiser for admin-authored email HTML. Emails are rendered in mail
// clients and in the dashboard preview, so scripts, event handlers, forms and dangerous URL
// schemes are removed. Anything not on the allow-list is dropped (tag removed, text kept).
const ALLOWED_TAGS = new Set([
  "a", "b", "strong", "i", "em", "u", "br", "p", "div", "span", "h1", "h2", "h3", "h4", "ul", "ol", "li",
  "table", "thead", "tbody", "tr", "td", "th", "hr", "img", "blockquote", "small", "center",
]);
const DROP_WITH_CONTENT = /<(script|style|iframe|object|embed|form|textarea|select|svg|math|head|title|noscript)\b[\s\S]*?<\/\1\s*>/gi;
const ALLOWED_ATTRS = new Set(["href", "src", "alt", "width", "height", "style", "dir", "align", "target", "colspan", "rowspan", "title", "bgcolor", "valign", "cellpadding", "cellspacing", "border"]);
const SAFE_URL = /^(https?:|mailto:|tel:|cid:|#|\{\w+\})/i;

const escAttr = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function cleanStyle(v) {
  const s = String(v);
  if (/expression\s*\(|url\s*\(|javascript:|behavior\s*:|@import|-moz-binding/i.test(s)) return "";
  return s.replace(/[<>]/g, "");
}

function parseAttrs(raw) {
  const out = [];
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(raw))) {
    const name = m[1].toLowerCase();
    const value = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : "";
    out.push([name, value]);
  }
  return out;
}

function sanitizeEmailHtml(input) {
  let html = String(input || "").slice(0, 60000);
  html = html.replace(/<!--[\s\S]*?-->/g, "").replace(DROP_WITH_CONTENT, "");
  return html.replace(/<\s*(\/?)\s*([a-zA-Z0-9]+)([^>]*)>/g, (full, slash, tagRaw, rest) => {
    const tag = tagRaw.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) return "";
    if (slash) return `</${tag}>`;
    const attrs = [];
    for (const [name, value] of parseAttrs(rest.replace(/\/\s*$/, ""))) {
      if (name.startsWith("on") || !ALLOWED_ATTRS.has(name)) continue;
      if (name === "href" || name === "src") {
        const v = value.trim().replace(/[\u0000-\u001f\u007f\s]+/g, "");
        if (!SAFE_URL.test(v)) continue;
        attrs.push(`${name}="${escAttr(value.trim())}"`);
      } else if (name === "style") {
        const st = cleanStyle(value);
        if (st) attrs.push(`style="${escAttr(st)}"`);
      } else {
        attrs.push(`${name}="${escAttr(value)}"`);
      }
    }
    if (tag === "a") {
      // Links always open safely.
      if (!attrs.some((a) => a.startsWith("target="))) attrs.push('target="_blank"');
      attrs.push('rel="noopener noreferrer"');
    }
    const selfClose = tag === "br" || tag === "hr" || tag === "img" ? " /" : "";
    return `<${tag}${attrs.length ? " " + attrs.join(" ") : ""}${selfClose}>`;
  });
}

module.exports = { sanitizeEmailHtml };
