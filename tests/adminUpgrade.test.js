// Run with:  node --test tests/adminUpgrade.test.js
// Pure logic of the admin-dashboard upgrade (no database, no network, no SMTP).
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const test = require("node:test");
const assert = require("node:assert/strict");

const { encrypt, decrypt, safeDecrypt } = require("../utils/secretBox");
const { sanitizeEmailHtml } = require("../utils/htmlSanitize");
const customTemplates = require("../email-sender/customTemplates");
const { render } = require("../email-sender/templates");
const { TEMPLATE_REGISTRY } = require("../email-sender/templateRegistry");

test("secretBox round-trips and never stores plaintext", () => {
  const enc = encrypt("p@ss w0rd!");
  assert.ok(enc.startsWith("v1:"));
  assert.ok(!enc.includes("p@ss"));
  assert.equal(decrypt(enc), "p@ss w0rd!");
  assert.notEqual(encrypt("x"), encrypt("x")); // random IV
});

test("secretBox rejects tampering and survives a changed key", () => {
  const enc = encrypt("secret");
  const parts = enc.split(":");
  parts[3] = Buffer.from("tampered").toString("base64");
  assert.throws(() => decrypt(parts.join(":")));
  assert.equal(safeDecrypt(parts.join(":")), "");
  assert.equal(safeDecrypt(""), "");
});

test("sanitizer removes scripts, handlers and dangerous URLs but keeps safe markup", () => {
  const out = sanitizeEmailHtml(
    '<p onclick="x()">Hi <b>there</b></p><script>alert(1)</script><iframe src="https://evil"></iframe>' +
      '<a href="javascript:alert(1)">bad</a><a href=" JaVaScRiPt:alert(1)">bad2</a><a href="https://ok.example">ok</a>' +
      '<img src="data:text/html;base64,AAA"><div style="background:url(javascript:1)">s</div><!-- c -->'
  );
  assert.ok(!/script|iframe|onclick|javascript|data:text|url\(|<!--/i.test(out), out);
  assert.ok(out.includes("<b>there</b>"));
  assert.ok(out.includes('href="https://ok.example"'));
  assert.ok(out.includes('rel="noopener noreferrer"'));
});

test("sanitizer keeps placeholders usable in links", () => {
  assert.ok(sanitizeEmailHtml('<a href="{appUrl}">Open</a>').includes('href="{appUrl}"'));
});

test("compose fills placeholders with escaped values (body) and plain values (subject)", () => {
  const out = customTemplates.compose({ key: "supportReply", subject: "Hi {name}", bodyHtml: "<p>Hello {name}, {unknown}</p>", data: { name: "A&B <i>" } });
  assert.equal(out.subject, "Hi A&B <i>");
  assert.ok(out.bodyHtml.includes("Hello A&amp;B &lt;i&gt;, {unknown}"));
});

test("security emails are subject-only: custom bodies are ignored", () => {
  const out = customTemplates.compose({ key: "otp", subject: "Your code", bodyHtml: "<p>no code here</p>", data: {} });
  assert.equal(out.subject, "Your code");
  assert.equal(out.bodyHtml, undefined);
});

test("subject cannot inject headers", () => {
  const out = customTemplates.compose({ key: "welcome", subject: "Hi\r\nBcc: x@y.z", data: {} });
  assert.ok(!/[\r\n]/.test(out.subject));
});

test("every registered template renders in English and Urdu with its sample data", () => {
  for (const t of TEMPLATE_REGISTRY) {
    for (const lang of ["en", "ur"]) {
      const r = render(t.key, t.sample, lang, { skipCustom: true });
      assert.ok(r.subject && r.html.includes("<html"), `${t.key}/${lang}`);
    }
  }
});

test("render applies a draft override and falls back to the default when it is empty", () => {
  const meta = TEMPLATE_REGISTRY.find((t) => t.key === "reviewReply");
  const custom = render("reviewReply", meta.sample, "en", { override: customTemplates.compose({ key: "reviewReply", subject: "Custom {name}", bodyHtml: "<p>Reply: {reply}</p>", data: meta.sample }) });
  assert.equal(custom.subject, "Custom Ayesha Khan");
  assert.ok(custom.html.includes("Reply: Thank you so much"));
  const dflt = render("reviewReply", meta.sample, "en", { override: {} });
  assert.ok(dflt.subject.includes("replied to your review"));
});

test("user text in review emails is escaped", () => {
  const r = render("reviewReply", { name: "<img src=x onerror=1>", reply: "<script>1</script>", comment: "c" }, "en", { skipCustom: true });
  assert.ok(!/<script>1|<img src=x/.test(r.html));
});

test("hero validation accepts the new community fields and rejects bad ones", () => {
  const { _internals } = require("../controllers/ourHeroesController");
  const base = { name: "A", address: "B", shortDescription: "C", fullDescription: "D" };
  const ok = _internals.validateBody({ ...base, category: "Charity", isFeatured: "true", sortOrder: "3" }, { partial: false });
  assert.deepEqual(ok.errors, {});
  assert.equal(ok.data.category, "charity");
  assert.equal(ok.data.isFeatured, true);
  assert.equal(ok.data.sortOrder, 3);
  const bad = _internals.validateBody({ ...base, category: "nope", isFeatured: "maybe", sortOrder: -1 }, { partial: false });
  assert.ok(bad.errors.category && bad.errors.isFeatured && bad.errors.sortOrder);
});

test("review admin text cleaning strips markup", () => {
  const { _internals } = require("../controllers/admin/reviewsAdminController");
  assert.equal(_internals.stripTags("<b>Great</b> app\u0000"), "Great  app".replace("  ", " "));
  assert.equal(_internals.statusOf({}), "approved");
  assert.equal(_internals.statusOf({ moderationStatus: "pending" }), "pending");
});
