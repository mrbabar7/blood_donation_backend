// Pictures of identity cards are deleted some time after the decision. What stays is who
// checked the identity and when (the review's own record).
//
// Only for blood banks that registered with the new form, and ownership transfers started
// under it. Older applications and their files are never touched here.
const Application = require("../../models/organizationApplicationModel");
const OrgDocument = require("../../models/organizationDocumentModel");
const Request = require("../../models/organizationRequestModel");
const storage = require("./documentStorage");

const KINDS = ["cnic_front", "cnic_back"];
const DAY = 24 * 3600 * 1000;
const BLOOD_FORM = 2;

/** Deletes one file. Throws unless it is really gone, so the next run tries again. */
async function erase(file) {
  if (!file || !file.publicId) return;
  const r = await storage.getDocumentStorage().remove(file);
  if (r && r.result && !["ok", "not found"].includes(r.result)) throw new Error(`storage answered ${r.result}`);
}

async function eraseApplication(app, now) {
  const docs = await OrgDocument.find({ applicationId: app._id, kind: { $in: KINDS }, status: { $ne: "erased" } }).lean();
  for (const d of docs) {
    // The file goes first: if that fails, the row still says where it is and the next run tries again.
    await erase(d.storage);
    await OrgDocument.updateOne({ _id: d._id }, { $set: { status: "erased", endedAt: d.endedAt || new Date(now), erasedAt: new Date(now), originalName: "", "storage.publicId": "" } });
  }
  await Application.updateOne({ _id: app._id }, { $set: { identityErasedAt: new Date(now) } });
  if (docs.length) await require("../../models/organizationEventModel").create({ applicationId: app._id, organizationId: app.organizationId || null, actorType: "system", type: "identity_files_erased", data: { files: docs.length } });
  return docs.length;
}

async function eraseTransfer(r, now) {
  let n = 0;
  for (const f of r.files.filter((x) => KINDS.includes(x.kind) && x.status !== "erased")) {
    await erase(f.storage);
    await Request.updateOne({ _id: r._id, "files._id": f._id }, { $set: { "files.$.status": "erased", "files.$.originalName": "", "files.$.storage.publicId": "" } });
    n += 1;
  }
  await Request.updateOne({ _id: r._id }, { $set: { identityErasedAt: new Date(now) } });
  return n;
}

/** Deletes the pictures of everything decided more than `days` ago. Safe to run again. */
async function eraseOld({ days, now = Date.now(), limit = 200 }) {
  const before = new Date(now - days * DAY);
  const waiting = { form: BLOOD_FORM, identityErasedAt: null };
  const apps = await Application.find({
    ...waiting,
    $or: [{ status: { $in: ["approved", "rejected"] }, "review.decidedAt": { $ne: null, $lte: before } }, { status: "withdrawn", withdrawnAt: { $ne: null, $lte: before } }],
  }).select("_id organizationId").limit(limit).lean();
  // A transfer that was cancelled or declined has no decision time, so its last change counts.
  const transfers = await Request.find({
    ...waiting, type: "ownership_transfer", open: false,
    $or: [{ "review.decidedAt": { $ne: null, $lte: before } }, { "review.decidedAt": null, updatedAt: { $lte: before } }],
  }).select("files").limit(limit).lean();
  let erased = 0;
  for (const [work, list] of [[eraseApplication, apps], [eraseTransfer, transfers]]) {
    for (const item of list) {
      try {
        erased += await work(item, now);
      } catch (err) {
        console.error(`[organizations] identity pictures of ${item._id} not deleted yet:`, err.message);
      }
    }
  }
  return erased;
}

module.exports = { BLOOD_FORM, KINDS, eraseOld };
