// Seekability (D-23, D-25; approved 21 Dec 2026): 100% - 10 points per open request,
// floor 10%, hidden for donors who can't take a request.
const test = require("node:test");
const assert = require("node:assert/strict");
const sk = require("../services/requestLifecycle/seekability");
const { lifecycleFor } = require("../services/requestLifecycle/discovery");

const NOW = new Date("2027-01-05T10:00:00Z");
const free = { _id: "d1", availabilitySwitch: true, isAvailable: true };

test("percentage: 100 minus 10 per open request, never below 10", () => {
  assert.deepEqual([0, 1, 3, 9, 10, 25].map(sk.percent), [100, 90, 70, 10, 10, 10]);
});

test("hidden, not 0%, for committed, resting, restricted and switch-off donors", () => {
  assert.equal(sk.hiddenReason(free, NOW), null);
  assert.equal(sk.hiddenReason({ ...free, commitmentCardId: "c" }, NOW), "committed");
  assert.equal(sk.hiddenReason({ ...free, activeDonationRequestId: "r" }, NOW), "committed");
  assert.equal(sk.hiddenReason({ ...free, nextAvailableDate: new Date(NOW.getTime() + 86400e3) }, NOW), "resting");
  assert.equal(sk.hiddenReason({ ...free, requestRestrictedUntil: new Date(NOW.getTime() + 3600e3) }, NOW), "restricted");
  assert.equal(sk.hiddenReason({ ...free, availabilitySwitch: false }, NOW), "unavailable");
  assert.equal(sk.seekabilityOf({ ...free, commitmentCardId: "c" }, 0, NOW).percent, null);
  assert.equal(sk.seekabilityOf(free, 2, NOW).percent, 80);
});

test("discovery: Pending + Accepted (held included) + legacy open requests count", () => {
  const donors = [{ ...free, _id: "d1" }, { ...free, _id: "d2", commitmentCardId: "x" }];
  const map = lifecycleFor(
    ["d1", "d2"],
    {
      counts: [
        { _id: { donorId: "d1", stage: "pending" }, n: 2 },
        { _id: { donorId: "d1", stage: "accepted" }, n: 1 },
      ],
      legacy: [{ _id: "d1", n: 1 }],
    },
    donors,
    NOW,
  );
  assert.equal(map.get("d1").open, 4);
  assert.equal(map.get("d1").seekability, 60);
  assert.equal(map.get("d2").seekability, null);
});
