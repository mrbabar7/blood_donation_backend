// Names and passwords against a real MongoDB and the real routes: the same rules wherever they
// are set, and every password that worked before still works.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const bcrypt = require("bcrypt");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const sent = [];
const mail = require("../email-sender/emailService");
mail.sendingEmail = async (to, _subject, html) => { sent.push({ to, code: (html.match(/\b\d{6}\b/) || [])[0] }); };

const { hashPassword, checkPassword } = require("../utils/passwords");
const { cleanName, nameProblem, newPasswordProblem } = require("../utils/accountRules");

let mongod, server, mongoose, User, base;
test.before(async () => {
  const { MongoMemoryServer } = require("mongodb-memory-server-core");
  mongod = await MongoMemoryServer.create();
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri(), { dbName: "accountrules" });
  User = require("../models/userMode");
  await User.init();
  const app = express();
  app.use(express.json());
  app.set("trust proxy", true); // each call uses its own address
  app.use("/auth", require("../routes/authRouter"));
  app.use("/user", require("../routes/userRouter"));
  app.put("/donor/change-password", require("../middlewares/authMiddleware").protect, require("../controllers/donorController/changePassword"));
  server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (server) await new Promise((ok) => server.close(ok));
  if (mongoose) await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

let n = 0;
const call = async (method, path, body, { token, lang } = {}) => {
  const r = await fetch(base + path, { method, headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.2.${n >> 8}.${++n & 255}`, ...(token && { Authorization: `Bearer ${token}` }), ...(lang && { "X-Lang": lang }) }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const post = (path, body, more) => call("POST", path, body, more);
const put = (path, body, more) => call("PUT", path, body, more);
const lastCode = (to) => sent.filter((m) => m.to === to).at(-1).code;
/** An account whose password was stored by the old code: bcrypt on the text itself. */
const oldAccount = async (password, extra = {}) => User.create({ name: "Saba Khan", email: `r${++n}@example.com`, password: await bcrypt.hash(password, 4), isVerified: true, ...extra });
const login = (email, password) => post("/auth/login", { email, password });

const LONG = "p".repeat(80);
const URDU = "پاسورڈ".repeat(8); // 48 characters, 96 bytes

test("rules: names of 2 to 60, new passwords of 8 to 128", () => {
  assert.equal(nameProblem("A"), "nameTooShort");
  assert.equal(nameProblem("  A  "), "nameTooShort");
  for (const v of [undefined, null, 5, {}, ""]) assert.equal(nameProblem(v), "nameTooShort");
  for (const v of ["Al", "علی", "a".repeat(60)]) assert.equal(nameProblem(v), null);
  assert.equal(nameProblem("a".repeat(61)), "nameTooLong");
  assert.equal(cleanName("  Saba   Khan "), "Saba Khan");
  for (const v of [undefined, null, 12345678, {}, ["12345678"], "1234567"]) assert.equal(newPasswordProblem(v), "passwordTooShort");
  for (const v of ["12345678", " spaces ", "a".repeat(128)]) assert.equal(newPasswordProblem(v), null);
  assert.equal(newPasswordProblem("a".repeat(129)), "passwordTooLong");
});

test("every character of a long password counts, and none is dropped quietly", async () => {
  for (const [password, near] of [[LONG, `${LONG.slice(0, 79)}q`], [URDU, `${URDU.slice(0, -1)}ا`], ["a".repeat(73), "a".repeat(72)]]) {
    const hash = await hashPassword(password);
    assert.equal(await checkPassword(password, hash), true);
    assert.equal(await checkPassword(near, hash), false);
  }
});

test("a password of up to 72 bytes is stored as before", async () => {
  const hash = await hashPassword("a".repeat(72));
  assert.equal(await bcrypt.compare("a".repeat(72), hash), true);
});

test("a missing password, or one that is not text, is wrong and never an error", async () => {
  const hash = await hashPassword("Secret#12");
  for (const v of [undefined, null, "", 5, {}, [], "x".repeat(5000)]) assert.equal(await checkPassword(v, hash), false);
  for (const h of [undefined, null, ""]) assert.equal(await checkPassword("Secret#12", h), false);
});

test("accounts with an old password still sign in, whatever its length, and are not changed", async () => {
  for (const password of ["123", "abc123", "Secret#12345", "longer than twelve", LONG, URDU, "a".repeat(300)]) {
    const user = await oldAccount(password);
    assert.equal((await login(user.email, password)).status, 200, password.slice(0, 20));
    assert.equal((await User.findById(user._id)).password, user.password);
  }
});

test("sign-up refuses what the rules refuse, in the person's language", async () => {
  const good = { name: "Al", email: "al@example.com", password: "12345678" };
  const bad = async (change, field, lang) => {
    const r = await post("/auth/signup", { ...good, email: `al${++n}@example.com`, ...change }, { lang });
    assert.deepEqual([r.status, r.body.field], [400, field], JSON.stringify(change));
    return r.body.message;
  };
  await bad({ name: "A" }, "name");
  await bad({ name: "a".repeat(61) }, "name");
  await bad({ email: "nope" }, "email");
  await bad({ email: { $gt: "" } }, "email");
  assert.match(await bad({ password: "1234567" }, "password"), /8 characters/);
  assert.match(await bad({ password: "1234567" }, "password", "ur"), /8 حروف/);
  assert.match(await bad({ password: "a".repeat(129) }, "password"), /128/);
});

test("sign-up, sign-in, change and reset agree: a 128-character password works in all of them", async () => {
  const email = `whole${++n}@example.com`;
  const first = "x".repeat(127) + "1";
  assert.equal((await post("/auth/signup", { name: "  Saba   Khan ", email: ` ${email.toUpperCase()}`, password: first })).status, 201);
  assert.equal((await User.findOne({ email })).name, "Saba Khan");
  const signedIn = await post("/auth/verify-otp", { email, otp: lastCode(email) });
  assert.equal(signedIn.status, 200);
  assert.equal((await login(email, "x".repeat(127) + "2")).status, 403);
  assert.equal((await login(` ${email.toUpperCase()} `, first)).status, 200);

  const second = "y".repeat(127) + "1";
  const token = signedIn.body.token;
  const change = (currentPassword, newPassword) => put("/user/change-password", { currentPassword, newPassword }, { token });
  assert.deepEqual((await change(first, "1234567")).body.field, "newPassword");
  assert.deepEqual((await change(first, "a".repeat(129))).body.field, "newPassword");
  assert.deepEqual((await change("x".repeat(127) + "2", second)).body.field, "currentPassword");
  assert.equal((await change(first, second)).status, 200);
  assert.equal((await login(email, second)).status, 200);

  await post("/auth/forgot-password", { email });
  const otp = lastCode(email);
  const reset = (newPassword) => post("/auth/reset-password", { email, otp, newPassword });
  assert.equal((await reset("1234567")).body.field, "password");
  assert.equal((await reset("a".repeat(129))).body.field, "password");
  assert.equal((await reset("z".repeat(128))).status, 200); // the refused ones did not use up the code
  assert.equal((await login(email, "z".repeat(128))).status, 200);
});

test("the older address for changing a password follows the same rules", async () => {
  const user = await oldAccount("abc123");
  const token = (await login(user.email, "abc123")).body.token;
  const change = (oldPassword, newPassword) => put("/donor/change-password", { oldPassword, newPassword }, { token });
  assert.equal((await change("abc123", "short")).status, 400);
  assert.equal((await change(undefined, "long enough")).status, 400);
  assert.equal((await change("wrong", "long enough")).status, 400);
  assert.equal((await change("abc123", "long enough")).status, 200);
  assert.equal((await login(user.email, "long enough")).status, 200);
});

test("a name changed in the profile follows the same rules", async () => {
  const user = await oldAccount("abc123");
  const token = (await login(user.email, "abc123")).body.token;
  assert.equal((await put("/user/profile", { fullName: " A " }, { token })).status, 400);
  assert.equal((await put("/user/profile", { fullName: { $set: 1 } }, { token })).status, 400);
  assert.equal((await put("/user/profile", { fullName: "a".repeat(61) }, { token })).status, 400);
  const ok = await put("/user/profile", { fullName: " Ali  Raza " }, { token });
  assert.deepEqual([ok.status, (await User.findById(user._id)).name], [200, "Ali Raza"]);
});

test("deleting an account that has no password asks for one instead of failing", async () => {
  const user = await oldAccount("abc123");
  const token = (await login(user.email, "abc123")).body.token;
  await User.updateOne({ _id: user._id }, { $unset: { password: "" } });
  const route = require("../routes/userRouter").stack.find((l) => l.route?.stack.some((s) => s.handle === require("../controllers/accountController/userController").deleteAccount)).route;
  const method = Object.keys(route.methods)[0].toUpperCase();
  assert.equal((await call(method, `/user${route.path}`, { password: "abc123" }, { token })).status, 400);
});
