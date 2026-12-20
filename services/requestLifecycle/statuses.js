// Status vocabulary of the new Request Lifecycle (engine "v2").
// Single source: statuses.json, an identical copy of which lives in the mobile app
// (src/constants/requestLifecycleStatuses.json). Both repositories test the file's
// SHA-256 against STATUS_FIXTURE_SHA256, so a change must be made in both.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const FIXTURE_PATH = path.join(__dirname, "statuses.json");
const fixture = require("./statuses.json");

const STATUS_FIXTURE_SHA256 = "8ad154347eee2931032f584e200837ff487568e911123967181e9818930521d2";

const keys = (list) => Object.freeze(list.map((x) => x.key));
const STAGES = keys(fixture.stages);
const FINALS = keys(fixture.finals);
const HOLD_REASONS = keys(fixture.holdReasons);
const LABELS = keys(fixture.labels);

const STAGE = Object.freeze(Object.fromEntries(STAGES.map((k) => [k.toUpperCase(), k])));
const FINAL = Object.freeze(Object.fromEntries(FINALS.map((k) => [k.toUpperCase(), k])));
const HOLD = Object.freeze(Object.fromEntries(HOLD_REASONS.map((k) => [k.toUpperCase(), k])));
const LABEL = Object.freeze(Object.fromEntries(LABELS.map((k) => [k.toUpperCase(), k])));

// Stored in the legacy `status` field of every new-engine card. No legacy query
// matches it, so the old engine, its worker and old app builds never see new cards.
const LEGACY_STATUS_FOR_V2 = "lifecycle_v2";
const ENGINE_V2 = "v2";

const fixtureSha256 = () => crypto.createHash("sha256").update(fs.readFileSync(FIXTURE_PATH)).digest("hex");

module.exports = {
  fixture,
  STAGES,
  FINALS,
  HOLD_REASONS,
  LABELS,
  STAGE,
  FINAL,
  HOLD,
  LABEL,
  LEGACY_STATUS_FOR_V2,
  ENGINE_V2,
  STATUS_FIXTURE_SHA256,
  fixtureSha256,
};
