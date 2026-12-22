// Removes all NGO data from a DEVELOPMENT database and DEVELOPMENT file storage (feature F0).
// NGO was removed from the product; the owner approved deleting its development data on
// 22 Dec 2026 ("our MongoDB database and storage contain testing data only"). Nothing is archived.
//
//   NODE_ENV=development node scripts/removeNgoData.js --database=<db name> [--cloudinary=<cloud name>]
//
// Safeguards (it refuses to run otherwise):
//   - NODE_ENV must not be "production", and the database name must not look like production
//     (contains "prod" or "live");
//   - --database must repeat the exact name of the database MONGO_URI connects to;
//   - storage is only touched when --cloudinary repeats CLOUDINARY_CLOUD_NAME. Only use it when
//     that Cloudinary account is not shared with production: the NGO folder is deleted whole.
//
// What it removes:
//   - every record in the `ngos` collection, then the collection itself;
//   - each NGO record's photo (Cloudinary or the old local public/images folder), the whole
//     Cloudinary folder images/ngo, and the local folder public/images/ngo;
//   - admin notifications about NGO records (meta.model "NGO");
//   - admin audit log entries about NGO records (directory actions on an "NGO", and
//     verification actions naming an NGO that no hospital, blood bank or ambulance shares);
//   - user notifications whose link or screen points to an NGO page.
// Generic data stays: hospital and blood bank listings that used the old ownership labels are
// kept and relabelled ("Trust / NGO" -> "Trust / Charitable", "NGO-run" -> "Charitable / Non-profit").
// It finishes by checking that nothing NGO-specific is left, and prints what it removed.
require("dotenv").config();
const fs = require("fs");
const path = require("path");

const LABELS = Object.freeze([
  { collection: "hospitals", from: "Trust / NGO", to: "Trust / Charitable" },
  { collection: "bloodbanks", from: "NGO-run", to: "Charitable / Non-profit" },
]);
const NGO_FOLDER = "images/ngo";
const LOCAL_NGO_DIR = path.join(__dirname, "..", "public", "images", "ngo");
const NGO_LINK = /(^|[^a-z])ngos?([^a-z]|$)/i; // "ngo"/"ngos" as a word, never "mongo"
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Throws unless the run is clearly aimed at a development database. Exported for tests. */
function checkTarget({ nodeEnv, connectedDb, confirmedDb }) {
  if (nodeEnv === "production") throw new Error("Refusing to run with NODE_ENV=production.");
  if (!connectedDb) throw new Error("Could not tell which database MONGO_URI points to.");
  if (/prod|live/i.test(connectedDb)) throw new Error(`Refusing: "${connectedDb}" looks like a production database.`);
  if (confirmedDb !== connectedDb) {
    throw new Error(`Refusing: pass --database=${connectedDb} to confirm this is the development database.`);
  }
}

/** Cloudinary + local disk storage. `deleteByUrl` resolves true when something was deleted. */
function createStorage({ cloudinary } = {}) {
  const publicIdOf = (url) => {
    const m = /\/upload\/(?:[^/]+\/)*?(?:v\d+\/)?(images\/ngo\/[^.?#]+)/.exec(url);
    return m ? m[1] : null;
  };
  return {
    async deleteByUrl(url) {
      if (typeof url !== "string" || !url) return false;
      if (url.includes("res.cloudinary.com")) {
        const id = cloudinary && publicIdOf(url);
        if (!id) return false;
        const r = await cloudinary.uploader.destroy(id, { resource_type: "image", invalidate: true });
        return r && r.result === "ok";
      }
      const idx = url.indexOf("/images/ngo/");
      if (idx === -1) return false;
      const file = path.join(LOCAL_NGO_DIR, path.basename(url.slice(idx)));
      if (!file.startsWith(LOCAL_NGO_DIR + path.sep)) return false;
      try {
        await fs.promises.unlink(file);
        return true;
      } catch (e) {
        if (e.code === "ENOENT") return false;
        throw e;
      }
    },
    async deleteFolder() {
      let cloud = 0;
      if (cloudinary) {
        let more = true;
        while (more) {
          const r = await cloudinary.api.delete_resources_by_prefix(`${NGO_FOLDER}/`, { resource_type: "image" });
          const n = Object.keys((r && r.deleted) || {}).length;
          cloud += n;
          more = !!(r && r.partial) && n > 0;
        }
        await cloudinary.api.delete_folder(NGO_FOLDER).catch(() => {}); // already gone is fine
      }
      let local = false;
      if (fs.existsSync(LOCAL_NGO_DIR)) {
        await fs.promises.rm(LOCAL_NGO_DIR, { recursive: true, force: true });
        local = true;
      }
      return { cloudinaryObjects: cloud, localFolderRemoved: local };
    },
    async remaining() {
      let cloud = null;
      if (cloudinary) {
        const r = await cloudinary.api.resources({ type: "upload", prefix: `${NGO_FOLDER}/`, max_results: 10 });
        cloud = ((r && r.resources) || []).length;
      }
      return { cloudinaryObjects: cloud, localFolder: fs.existsSync(LOCAL_NGO_DIR) };
    },
  };
}

async function exists(db, name) {
  return (await db.listCollections({ name }, { nameOnly: true }).toArray()).length > 0;
}

/** Removes NGO data. `storage` is null when storage was not confirmed. Exported for tests. */
async function removeNgoData(db, { storage = null } = {}) {
  const out = {
    ngoRecords: 0,
    photos: { deleted: 0, notFound: 0, skipped: 0 },
    storageFolder: null,
    adminNotifications: 0,
    auditLogs: 0,
    userNotifications: 0,
    relabelled: {},
    remaining: null,
  };

  const ngos = (await exists(db, "ngos"))
    ? await db.collection("ngos").find({}, { projection: { name: 1, image: 1 } }).toArray()
    : [];
  out.ngoRecords = ngos.length;

  // Photos first, while their URLs are still known.
  for (const n of ngos) {
    if (!n.image) continue;
    if (!storage) out.photos.skipped += 1;
    else if (await storage.deleteByUrl(n.image)) out.photos.deleted += 1;
    else out.photos.notFound += 1;
  }
  if (storage) out.storageFolder = await storage.deleteFolder();

  if (await exists(db, "adminnotifications")) {
    const r = await db.collection("adminnotifications").deleteMany({ "meta.model": "NGO" });
    out.adminNotifications = r.deletedCount;
  }

  if (await exists(db, "auditlogs")) {
    // Names an NGO shares with a generic listing are left alone: the entry may be about that listing.
    const generic = new Set();
    for (const c of ["hospitals", "bloodbanks", "ambulances"]) {
      if (!(await exists(db, c))) continue;
      (await db.collection(c).distinct("name")).forEach((n) => generic.add(String(n)));
    }
    const names = [...new Set(ngos.map((n) => String(n.name || "").trim()))].filter((n) => n.length >= 3 && !generic.has(n));
    const or = [{ category: "directories", action: /\bNGOs?\b/ }];
    for (const n of names) or.push({ category: "verification", action: new RegExp(`^(Approved|Rejected) verification for ${escape(n)}(:|$)`) });
    const r = await db.collection("auditlogs").deleteMany({ $or: or });
    out.auditLogs = r.deletedCount;
  }

  if (await exists(db, "notifications")) {
    const r = await db.collection("notifications").deleteMany({
      $or: [{ link: NGO_LINK }, { "data.screen": NGO_LINK }, { "data.pathname": NGO_LINK }],
    });
    out.userNotifications = r.deletedCount;
  }

  for (const l of LABELS) {
    out.relabelled[l.collection] = (await exists(db, l.collection))
      ? (await db.collection(l.collection).updateMany({ orgType: l.from }, { $set: { orgType: l.to } })).modifiedCount
      : 0;
  }

  if (await exists(db, "ngos")) await db.collection("ngos").drop();

  out.remaining = await checkRemaining(db, storage);
  return out;
}

/** What NGO-specific data is still there (all zero / false when the cleanup is complete). */
async function checkRemaining(db, storage) {
  const count = async (c, q) => ((await exists(db, c)) ? db.collection(c).countDocuments(q) : 0);
  return {
    ngosCollection: await exists(db, "ngos"),
    adminNotifications: await count("adminnotifications", { "meta.model": "NGO" }),
    directoryAuditLogs: await count("auditlogs", { category: "directories", action: /\bNGOs?\b/ }),
    userNotifications: await count("notifications", { $or: [{ link: NGO_LINK }, { "data.screen": NGO_LINK }] }),
    oldLabels: {
      hospitals: await count("hospitals", { orgType: LABELS[0].from }),
      bloodbanks: await count("bloodbanks", { orgType: LABELS[1].from }),
    },
    storage: storage ? await storage.remaining() : "not checked (storage not confirmed)",
  };
}

function argValue(name) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

async function main() {
  const mongoose = require("mongoose");
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error("Set MONGO_URI to the DEVELOPMENT database.");
  await mongoose.connect(uri);
  try {
    const db = mongoose.connection.db;
    checkTarget({ nodeEnv: process.env.NODE_ENV, connectedDb: db.databaseName, confirmedDb: argValue("database") });

    let storage = null;
    const confirmedCloud = argValue("cloudinary");
    if (confirmedCloud) {
      if (confirmedCloud !== process.env.CLOUDINARY_CLOUD_NAME) {
        throw new Error("Refusing: --cloudinary must equal CLOUDINARY_CLOUD_NAME of the development account.");
      }
      const cloudinary = require("cloudinary").v2;
      cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
        api_key: process.env.CLOUDINARY_API_KEY,
        api_secret: process.env.CLOUDINARY_API_SECRET,
        secure: true,
      });
      storage = createStorage({ cloudinary });
    }

    console.log(`Removing NGO data from database "${db.databaseName}"${storage ? ` and Cloudinary "${confirmedCloud}"` : " (storage not confirmed, files left alone)"}…`);
    const r = await removeNgoData(db, { storage });
    console.log(JSON.stringify(r, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { checkTarget, createStorage, removeNgoData, checkRemaining, LABELS };
