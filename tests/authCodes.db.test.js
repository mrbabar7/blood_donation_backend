// The emailed codes and Google sign-in against a real MongoDB and the real routes: no
// request may sign in, reset a password or receive a code without the proof it needs.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.GOOGLE_CLIENT_ID = "client";
process.env.GOOGLE_CLIENT_SECRET = "secret";
process.env.GOOGLE_CALLBACK_URL = "https://server.test/api/auth/google/callback";

// Every email is kept here instead of being sent.
const sent = [];
const mail = require("../email-sender/emailService");
mail.sendingEmail = async (to, _subject, html) => { sent.push({ to, code: (html.match(/\b\d{6}\b/) || [])[0], html }); };

let mongod, server, mongoose, User, Session, EmailCode, svc, google, base;

test.before(async () => {
  const { MongoMemoryServer } = require("mongodb-memory-server-core");
  mongod = await MongoMemoryServer.create();
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "authcodes" });
  User = require("../models/userMode");
  Session = require("../models/sessionModel");
  EmailCode = require("../models/emailCodeModel");
  await Promise.all([User.init(), Session.init(), EmailCode.init()]);
  svc = require("../utils/sessionService");
  google = require("../config/googleSignIn");
  require("../config/passport");
  const app = express();
  app.use(express.json());
  app.set("trust proxy", true); // each call uses its own address, so only the per-email limits count
  const { protect } = require("../middlewares/authMiddleware");
  const account = require("../controllers/accountController/userController");
  app.get("/me", protect, (req, res) => res.json({ id: String(req.user._id) }));
  app.post("/change-email", protect, account.requestEmailChange);
  app.post("/confirm-email", protect, account.verifyEmailChange);
  app.use("/auth", require("../routes/authRouter"));
  app.use("/api/auth", require("../routes/googleSignup"));
  server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (server) await new Promise((ok) => server.close(ok));
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

let n = 0;
const address = () => `10.1.${n >> 8}.${++n & 255}`;
const post = async (path, body, token) => {
  const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": address(), ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const lastCode = (to) => sent.filter((m) => m.to === to).at(-1).code;
const other = (code) => String((Number(code) + 1) % 1000000).padStart(6, "0");
const PASSWORD = "Secret#1";
const hash = (p) => require("bcrypt").hash(p, 4);
const person = async (extra = {}) => User.create({ name: "Saba Khan", email: `p${++n}@example.com`, password: await hash(PASSWORD), isVerified: true, ...extra });
const newcomer = async () => {
  const email = `new${++n}@example.com`;
  const r = await post("/auth/signup", { name: "Saba Khan", email, password: PASSWORD });
  assert.equal(r.status, 201);
  return email;
};
const BAD_CODES = [undefined, null, "", " ", "12345", "1234567", "abcdef", 123456, true, [], ["123456"], {}, { $ne: null }, { $gt: "" }, "undefined", "null", "١٢٣٤٥٦"];
const BAD_EMAILS = [undefined, null, "", "nope", 5, true, [], {}, { $gt: "" }, { $ne: null }, { $regex: ".*" }];

test("no code, or a malformed one, never signs in or resets, with or without a code waiting", async () => {
  const quiet = await person();
  const waiting = await newcomer();
  for (const email of [quiet.email, waiting]) {
    for (const otp of BAD_CODES) {
      // A new account's limit is ten tries in ten minutes, so the handlers are called directly.
      for (const [name, handler] of [["verify", require("../controllers/authController/otpVarify").verifyOTP], ["reset", require("../controllers/authController/forgotPassword").resetPassword]]) {
        const res = { status(c) { this.c = c; return this; }, json(b) { this.b = b; return this; }, cookie() { throw new Error("cookie set"); } };
        await handler({ headers: {}, body: { email, otp, newPassword: "Stolen#1" } }, res);
        assert.equal(res.c, 400, `${name} ${JSON.stringify(otp)}`);
        assert.equal(res.b.code, "OTP_INVALID");
        assert.equal(res.b.token, undefined);
      }
    }
  }
  assert.equal(await Session.countDocuments({}), 0);
  assert.ok(await require("bcrypt").compare(PASSWORD, (await User.findById(quiet._id)).password));
});

test("the exact requests from the report are refused by the real routes", async () => {
  const victim = await person();
  assert.equal((await post("/auth/verify-otp", { email: victim.email })).status, 400);
  assert.equal((await post("/auth/reset-password", { email: victim.email, newPassword: "Stolen#1" })).status, 400);
  assert.equal((await post("/auth/login", { email: victim.email, password: PASSWORD })).status, 200);
});

test("an email that is not text never reaches an account", async () => {
  await person();
  const before = await User.find({}).lean();
  for (const email of BAD_EMAILS) {
    assert.equal((await post("/auth/verify-otp", { email })).status, 400);
    assert.equal((await post("/auth/verify-otp", { email, otp: "123456" })).status, 400);
    assert.equal((await post("/auth/reset-password", { email, otp: "123456", newPassword: "Stolen#1" })).status, 400);
    const mails = sent.length;
    assert.equal((await post("/auth/forgot-password", { email })).status, 404);
    assert.equal((await post("/auth/resend-otp", { email })).status, 404);
    assert.equal(sent.length, mails);
  }
  assert.deepEqual(await User.find({}).lean(), before);
});

test("sign-up: the right code signs in once", async () => {
  const email = await newcomer();
  const code = lastCode(email);
  const wrong = await post("/auth/verify-otp", { email, otp: other(code) });
  assert.deepEqual([wrong.status, wrong.body.code], [400, "OTP_INVALID"]);
  const ok = await post("/auth/verify-otp", { email: ` ${email.toUpperCase()} `, otp: code });
  assert.equal(ok.status, 200);
  assert.equal((await fetch(`${base}/me`, { headers: { Authorization: `Bearer ${ok.body.token}` } })).status, 200);
  assert.equal((await post("/auth/verify-otp", { email, otp: code })).status, 400);
});

test("two equal requests at the same moment use the code once", async () => {
  const email = await newcomer();
  const otp = lastCode(email);
  const all = await Promise.all([1, 2, 3, 4].map(() => post("/auth/verify-otp", { email, otp })));
  assert.equal(all.filter((r) => r.status === 200).length, 1);
});

test("five wrong tries cancel the code, also when they arrive together", async () => {
  const email = await newcomer();
  const code = lastCode(email);
  const wrong = await Promise.all([1, 2, 3, 4, 5, 6].map(() => post("/auth/verify-otp", { email, otp: other(code) })));
  assert.equal(wrong.filter((r) => r.status === 429).length, 2);
  const late = await post("/auth/verify-otp", { email, otp: code });
  assert.deepEqual([late.status, late.body.code], [429, "OTP_ATTEMPTS_EXCEEDED"]);
  assert.equal((await post("/auth/resend-otp", { email })).status, 200);
  assert.equal((await post("/auth/verify-otp", { email, otp: lastCode(email) })).status, 200);
});

test("an expired code and a replaced code are refused", async () => {
  const email = await newcomer();
  const first = lastCode(email);
  await post("/auth/resend-otp", { email });
  const second = lastCode(email);
  if (first !== second) assert.equal((await post("/auth/verify-otp", { email, otp: first })).status, 400);
  await EmailCode.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1) } });
  assert.equal((await post("/auth/verify-otp", { email, otp: second })).status, 400);
});

test("a code works only for its own purpose, account and address", async () => {
  const email = await newcomer();
  const someoneElse = await newcomer();
  const verifyCode = lastCode(email);
  assert.equal((await post("/auth/reset-password", { email, otp: verifyCode, newPassword: "Another#1" })).status, 400);
  if (lastCode(someoneElse) !== verifyCode) assert.equal((await post("/auth/verify-otp", { email: someoneElse, otp: verifyCode })).status, 400);
  await post("/auth/forgot-password", { email });
  const resetCode = lastCode(email);
  if (resetCode !== verifyCode) assert.equal((await post("/auth/verify-otp", { email, otp: resetCode })).status, 400);
  await User.updateOne({ email }, { $set: { email: `moved-${email}` } });
  assert.equal((await post("/auth/reset-password", { email: `moved-${email}`, otp: resetCode, newPassword: "Another#1" })).status, 400);
});

test("reset: a refused password keeps the code; the right one changes it and signs every phone out", async () => {
  const user = await person();
  const { token } = await svc.startSession(user, { headers: {}, ip: "1.1.1.1" });
  await post("/auth/forgot-password", { email: user.email });
  const otp = lastCode(user.email);
  for (const newPassword of [undefined, null, "", "short", 12345678, { $gt: "" }])
    assert.equal((await post("/auth/reset-password", { email: user.email, otp, newPassword })).body.field, "password");
  assert.equal((await post("/auth/reset-password", { email: user.email, otp, newPassword: "Another#1" })).status, 200);
  assert.equal((await fetch(`${base}/me`, { headers: { Authorization: `Bearer ${token}` } })).status, 401);
  assert.equal((await post("/auth/reset-password", { email: user.email, otp, newPassword: "Stolen#1" })).status, 400);
  assert.equal((await post("/auth/login", { email: user.email, password: "Another#1" })).status, 200);
});

test("an unknown address gets the same answer as a wrong code", async () => {
  const user = await person();
  for (const path of ["/auth/verify-otp", "/auth/reset-password"]) {
    const body = { otp: "123456", newPassword: "Another#1" };
    assert.deepEqual(await post(path, { ...body, email: "nobody@example.com" }), await post(path, { ...body, email: user.email }));
  }
});

test("sign-in cannot skip the code, and a wrong password sends no email", async () => {
  const email = await newcomer();
  const mails = sent.length;
  assert.equal((await post("/auth/login", { email, password: "Wrong#12" })).status, 403);
  assert.equal(sent.length, mails);
  const r = await post("/auth/login", { email, password: PASSWORD });
  assert.deepEqual([r.status, r.body.notVerified, r.body.token], [401, true, undefined]);
  assert.equal((await post("/auth/verify-otp", { email, otp: lastCode(email) })).status, 200);
  const again = await post("/auth/resend-otp", { email });
  assert.deepEqual([again.status, again.body.code], [400, "ALREADY_VERIFIED"]);
});

test("a suspended account is not signed in by a code", async () => {
  const email = await newcomer();
  await User.updateOne({ email }, { $set: { isBanned: true } });
  const r = await post("/auth/verify-otp", { email, otp: lastCode(email) });
  assert.deepEqual([r.status, r.body.code, r.body.token], [403, "ACCOUNT_SUSPENDED", undefined]);
});

test("codes are stored only as a hash", async () => {
  const email = await newcomer();
  const user = await User.findOne({ email }).lean();
  assert.ok(!JSON.stringify([user, await EmailCode.find({ userId: user._id }).lean()]).includes(lastCode(email)));
});

test("email change needs the code sent to the new address", async () => {
  const user = await person();
  const { token } = await svc.startSession(user, { headers: {}, ip: "1.1.1.1" });
  const newEmail = `changed${n}@example.com`;
  assert.equal((await post("/change-email", { newEmail: { $gt: "" } }, token)).status, 400);
  assert.equal((await post("/change-email", { newEmail }, token)).status, 200);
  for (const otp of [undefined, { $ne: null }, other(lastCode(newEmail))]) assert.equal((await post("/confirm-email", { otp }, token)).status, 400);
  assert.equal((await post("/confirm-email", { otp: lastCode(newEmail) }, token)).status, 200);
  assert.equal((await User.findById(user._id)).email, newEmail);
});

// ---- Google

const get = (path) => fetch(base + path, { redirect: "manual", headers: { "X-Forwarded-For": address() } });
const start = (query) => get(`/api/auth/google?${new URLSearchParams({ platform: "mobile", redirect_uri: google.APP_RETURN_URL, ...query })}`);
const stateOf = (r) => new URL(r.headers.get("location")).searchParams.get("state");
const callback = (state) => get(`/api/auth/google/callback?${new URLSearchParams({ code: "from-google", ...(state !== undefined && { state }) })}`);

// Google itself is replaced; everything on this server is real.
const signInAs = (profile) => {
  const strategy = require("passport")._strategy("google");
  strategy._oauth2.getOAuthAccessToken = (_c, _p, done) => done(null, "google-token", "", {});
  strategy.userProfile = (_t, done) => done(null, profile);
};
const profile = (email, id = `g${++n}`, verified = true) => ({ id, displayName: "Google Person", emails: [{ value: email, verified }], photos: [], _json: { email_verified: verified } });

test("Google: a crafted return address is refused before anything reaches Google", async () => {
  for (const uri of ["https://evil.test", "https://evil.test/?blooddonation://google-auth-success", "blooddonation://google-auth-success@evil.test", "blooddonation://google-auth-success/../x", "blooddonation://other", "BLOODDONATION://google-auth-success", " blooddonation://google-auth-success", "javascript:alert(1)", "//evil.test"]) {
    const r = await start({ redirect_uri: uri });
    assert.equal(r.status, 400, uri);
    assert.equal(r.headers.get("location"), null);
  }
  assert.equal((await get(`/api/auth/google?platform=mobile&redirect_uri=blooddonation://google-auth-success&redirect_uri=https://evil.test`)).status, 400);
  assert.equal((await start({ code_challenge: "short" })).status, 400);
});

test("Google: a changed, unsigned, foreign or old state creates no account, session or redirect", async () => {
  const email = `victim${++n}@gmail.com`;
  signInAs(profile(email));
  const jwt = require("jsonwebtoken");
  const good = stateOf(await start({}));
  const [h, , s] = good.split(".");
  const evil = { platform: "mobile", returnUrl: "https://evil.test" };
  const states = [undefined, "", "x", JSON.stringify({ platform: "mobile", redirectUri: "https://evil.test" }), `${h}.${Buffer.from(JSON.stringify(evil)).toString("base64url")}.${s}`, jwt.sign(evil, process.env.JWT_SECRET), jwt.sign(evil, null, { algorithm: "none" }), google.signState(evil)];
  const sessions = await Session.countDocuments({});
  for (const state of states) {
    const r = await callback(state);
    assert.equal(r.status, 400, String(state));
    assert.equal(r.headers.get("location"), null);
  }
  assert.equal(await User.countDocuments({ email }), 0);
  assert.equal(await Session.countDocuments({}), sessions);
});

test("Google: the code goes only to the app, without personal details, and works once", async () => {
  const email = `ok${++n}@gmail.com`;
  signInAs(profile(email));
  const r = await callback(stateOf(await start({})));
  const to = r.headers.get("location");
  assert.ok(to.startsWith(`${google.APP_RETURN_URL}?code=`));
  assert.deepEqual([...new URL(to).searchParams.keys()], ["code"]);
  const code = new URL(to).searchParams.get("code");
  const done = await post("/auth/google/exchange", { code });
  assert.deepEqual([done.status, done.body.user.email], [200, email]);
  assert.equal((await post("/auth/google/exchange", { code })).status, 401);
});

test("Google: a code that another app caught is useless without the secret of the app that asked", async () => {
  signInAs(profile(`pkce${++n}@gmail.com`));
  const verifier = "v".repeat(43);
  const r = await callback(stateOf(await start({ code_challenge: google.challengeFor(verifier) })));
  const code = new URL(r.headers.get("location")).searchParams.get("code");
  for (const codeVerifier of [undefined, "", null, "w".repeat(43), { $ne: null }, ["v"]]) assert.equal((await post("/auth/google/exchange", { code, codeVerifier })).status, 401);
  assert.equal((await post("/auth/google/exchange", { code, codeVerifier: verifier })).status, 200);
});

test("Google: a refused sign-in returns to the app without a code", async () => {
  signInAs(null);
  const state = stateOf(await start({}));
  const r = await get(`/api/auth/google/callback?${new URLSearchParams({ error: "access_denied", state })}`);
  assert.equal(r.headers.get("location"), `${google.APP_RETURN_URL}?error=cancelled`);
});

test("Google: only an address Google confirmed is linked, and an unproved password stops working", async () => {
  const user = await person();
  signInAs(profile(user.email, `g${++n}`, false));
  assert.match((await callback(stateOf(await start({})))).headers.get("location"), /error=cancelled$/);
  assert.equal((await User.findById(user._id)).googleId, undefined);

  signInAs(profile(user.email));
  assert.match((await callback(stateOf(await start({})))).headers.get("location"), /code=/);
  assert.equal((await post("/auth/login", { email: user.email, password: PASSWORD })).status, 200);

  const claimed = await newcomer(); // someone signs up with an address that is not theirs
  signInAs(profile(claimed));
  assert.match((await callback(stateOf(await start({})))).headers.get("location"), /code=/);
  assert.equal((await post("/auth/login", { email: claimed, password: PASSWORD })).status, 401);
});
