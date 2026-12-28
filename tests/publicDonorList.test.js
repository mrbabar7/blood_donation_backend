// The donor list anyone can open without signing in (GET /seeker/hero/search) sends only what a
// donor card shows.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Donor } = require("../models/formModel");
const { showLandingPageDonors } = require("../controllers/seekerController/showLandingPageDonors");

test("a donor's position, age, phone number and account flags are never in the public list", async (t) => {
  const donor = {
    _id: "64b000000000000000000001", userId: "64b000000000000000000002", fullName: "Test Donor", bloodType: "O+", age: 31, gender: "male",
    mobileNumber: "03001234567", province: "Punjab", district: "Lahore", isAvailable: true, livesSaved: 2, donorCode: "PK-LAH-0001",
    location: { latitude: 31.5204, longitude: 74.3587 }, geo: { type: "Point", coordinates: [74.3587, 31.5204] },
    isFlagged: true, flagReason: "private note", lastDonationDate: new Date("2026-01-01"),
  };
  t.mock.method(Donor, "find", () => ({ limit: () => ({ lean: async () => [donor] }) }));
  let sent = null;
  await showLandingPageDonors({ query: {} }, { status: () => ({ json: (body) => (sent = body) }) });

  assert.equal(sent.length, 1);
  const { fullName, bloodType, district, isAvailable, livesSaved, daysRemaining } = sent[0];
  assert.deepEqual({ fullName, bloodType, district, isAvailable, livesSaved, daysRemaining }, { fullName: "Test Donor", bloodType: "O+", district: "Lahore", isAvailable: true, livesSaved: 2, daysRemaining: 0 });
  for (const field of ["location", "geo", "age", "gender", "donorCode", "isFlagged", "flagReason"]) assert.equal(field in sent[0], false, field);
  assert.doesNotMatch(JSON.stringify(sent), /31\.5204|74\.3587|03001234567|private note/);
});
