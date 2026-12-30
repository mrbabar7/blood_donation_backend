// The address Google sends people back to, for each environment, through the real routes.
// Run: node --test tests/googleCallback.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const path = require("node:path");

const PRODUCTION = "https://blooddonation.pk/api/auth/google/callback";
const TESTING = "https://blooddonationbackend-production-d21d4279.up.railway.app/api/auth/google/callback";
const root = path.join(__dirname, "..");

// Each environment gets its own process, as on a real server: the address is read at the start.
const visit = (callbackUrl, paths) => {
  const script = `
    const express = require("express"), passport = require("passport");
    require("./config/passport");
    const app = express();
    app.use(passport.initialize());
    app.use(["/api/auth", "/auth"], require("./routes/googleSignup"));
    const s = app.listen(0, "127.0.0.1", async () => {
      const out = [];
      for (const p of ${JSON.stringify(paths)}) {
        const r = await fetch("http://127.0.0.1:" + s.address().port + p, { redirect: "manual" });
        out.push({ status: r.status, to: r.headers.get("location") });
      }
      console.log("RESULT" + JSON.stringify(out));
      process.exit(0);
    });`;
  const env = { ...process.env, JWT_SECRET: "test-secret", GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "secret", GOOGLE_CALLBACK_URL: callbackUrl };
  const run = spawnSync(process.execPath, ["-e", script], { cwd: root, env, encoding: "utf8", timeout: 30000 });
  const line = run.stdout.split("\n").find((l) => l.startsWith("RESULT"));
  assert.ok(line, run.stderr);
  return { answers: JSON.parse(line.slice(6)), log: run.stdout + run.stderr };
};
const START = "/api/auth/google?platform=mobile&redirect_uri=blooddonation%3A%2F%2Fgoogle-auth-success";
const sentToGoogle = (answer) => new URL(answer.to).searchParams.get("redirect_uri");

for (const [name, own, foreign] of [["Production", PRODUCTION, "railway.app"], ["Railway Testing", TESTING, "blooddonation.pk"]]) {
  test(`${name}: Google is given exactly this environment's address, and that address answers`, () => {
    const { pathname } = new URL(own);
    const { answers } = visit(own, [START, START.replace("/api", ""), pathname, pathname.replace("/api", "")]);
    for (const a of answers.slice(0, 2)) {
      assert.equal(new URL(a.to).origin, "https://accounts.google.com");
      assert.equal(sentToGoogle(a), own);
      assert.ok(!a.to.includes(foreign));
    }
    // 400 is the state check of the callback route itself; a missing route would be 404
    assert.deepEqual(answers.slice(2).map((a) => a.status), [400, 400]);
  });
}

test("spaces pasted around the address do not reach Google", () => {
  assert.equal(sentToGoogle(visit(` ${TESTING}\n`, [START]).answers[0]), TESTING);
});

test("a missing or wrong address never falls back to another server: the app is told it failed", () => {
  for (const value of ["", "/api/auth/google/callback", "https://server.test/api/api/auth/google/callback", "https://server.test"]) {
    const { answers, log } = visit(value, [START]);
    assert.equal(answers[0].to, "blooddonation://google-auth-success?error=failed", value);
    assert.match(log, /Google sign-in is off/);
  }
});

test("no environment's address is written into the code, and the server mounts both paths", () => {
  for (const f of ["config/googleSignIn.js", "config/passport.js", "routes/googleSignup.js"])
    assert.doesNotMatch(readFileSync(path.join(root, f), "utf8"), /blooddonation\.pk|railway/, f);
  assert.match(readFileSync(path.join(root, "server.js"), "utf8"), /app\.use\(\["\/api\/auth", "\/auth"\], googleSignup\)/);
});
