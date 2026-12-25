// "Hide from My List" (D-3) for a finished request, and what the replaced request system
// must not leave behind. In-memory world, no database.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const { DonationRequest } = require("../models/formModel");
const { makeWorld } = require("./helpers/lifecycleWorld");

const list = (w, userId, query) => w.svc.listCards({ userId, query: { limit: 50, ...query } });
const paths = (router) => router.stack.filter((l) => l.route).map((l) => l.route.path);

test("Hide from My List: own list only, finished only, recorded, nothing deleted", async () => {
  const w = makeWorld();
  const { card } = await w.svc.createSimpleRequest({ seekerUserId: w.seeker, body: { donorId: "donor1", bloodGroup: "O+" } });
  assert.equal((await w.svc.hideFromMyList({ userId: w.seeker, cardId: card.id })).code, "REQUEST_STILL_ACTIVE");
  await w.svc.act({ userId: w.donorUser, cardId: card.id, action: "cant_help_now" });
  assert.equal((await w.svc.hideFromMyList({ userId: "stranger", cardId: card.id })).code, "NOT_FOUND");
  assert.equal((await w.svc.hideFromMyList({ userId: w.seeker, cardId: "nope" })).code, "NOT_FOUND");
  const before = w.db.cards.length;
  assert.equal((await w.svc.hideFromMyList({ userId: w.seeker, cardId: card.id })).ok, true);
  assert.equal((await list(w, w.seeker, { role: "seeker", tab: "history" })).total, 0);
  assert.equal((await list(w, w.donorUser, { role: "donor", tab: "history" })).total, 1, "the donor's list is unaffected");
  assert.equal(w.db.cards.length, before);
  assert.deepEqual(w.db.events.filter((e) => e.type === "hidden_from_list").map((e) => e.actorRole), ["seeker"]);
  assert.equal((await w.svc.getCard({ userId: w.seeker, cardId: card.id })).ok, true, "a link to it still opens");
});

test("the replaced request system is gone: its endpoints, fields and statuses", () => {
  for (const file of ["../routes/seekerRouter", "../routes/donorRoutes"])
    for (const p of paths(require(file))) assert.doesNotMatch(p, /send-request|cancel-request|my-requests|respond-email|\/(accept|reject|mark-donated|start-donation|cannot-donate)\/|requests\//, p);
  const fields = Object.keys(DonationRequest.schema.paths);
  for (const gone of ["status", "lockedAt", "acceptedAt", "donationStartedAt", "donationAgreedAt", "completedAt", "expireAt"]) assert.ok(!fields.includes(gone), gone);
  assert.ok(!DonationRequest.schema.indexes().some(([, o]) => o && "expireAfterSeconds" in o), "requests are never deleted by the database");
});

test("the Request Lifecycle has no on/off switch", () => {
  const root = path.join(__dirname, "..");
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (["node_modules", "tests", ".git"].includes(e.name) ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith(".js") ? [path.join(d, e.name)] : []));
  for (const f of walk(root)) assert.doesNotMatch(fs.readFileSync(f, "utf8"), /REQUEST_LIFECYCLE_V2|isLifecycleV2Enabled/, f);
});
