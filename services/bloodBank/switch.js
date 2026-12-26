// The switch for the new Blood Bank. It is off unless the server has NEW_BLOOD_BANK=on.
//
// Off: its routes answer 404, no job runs, and none of its collections or indexes are
// created. On: the first use checks that the database can run transactions and prepares the
// collections. Without transactions the new Blood Bank refuses to work (503), because a bag,
// its hold and its history must change together or not at all.
const { ApplicationError } = require("../organizations/applications");
const { checkTransactions, describe } = require("../../utils/transactionSupport");

const isOn = () => String(process.env.NEW_BLOOD_BANK || "").trim().toLowerCase() === "on";

const models = () => [
  require("../../models/bloodBatchModel"),
  require("../../models/bloodUnitModel"),
  require("../../models/bloodHoldModel"),
  require("../../models/bloodLedgerModel"),
  require("../../models/bloodStockOperationModel"),
  require("../../models/bloodActionKeyModel"),
  require("../../models/bloodStockCheckModel"),
  require("../../models/bloodBankRequestModel"),
  require("../../models/bloodRequesterModel"),
  require("../../models/bloodBankSettingsModel"),
  require("../../models/bloodAlertModel"),
  require("../../models/bloodBankProfileModel"),
];

let preparing = null;

async function prepare() {
  const support = await checkTransactions();
  if (!support.supported) {
    console.error(`[blood-bank] not started. ${describe(support)}`);
    throw new ApplicationError(503, "BLOOD_BANK_UNAVAILABLE", "Blood bank stock isn't available right now. Please try again later.");
  }
  // The unique indexes are part of the safety rules, so they must exist before first use.
  for (const M of models()) {
    await M.createCollection(M.VALIDATOR ? { validator: M.VALIDATOR } : {});
    await M.createIndexes();
  }
}

/** Resolves when the new Blood Bank may be used. A failed attempt is tried again next time. */
function ready() {
  if (!isOn()) return Promise.reject(new ApplicationError(404, "NOT_FOUND", "Not found."));
  if (!preparing) {
    preparing = prepare().catch((err) => {
      preparing = null;
      throw err;
    });
  }
  return preparing;
}

/** Express guard for every new Blood Bank route. */
async function guard(req, res, next) {
  try {
    await ready();
    next();
  } catch (err) {
    require("../../controllers/organizationController").sendError(res, err);
  }
}

module.exports = { isOn, ready, guard };
