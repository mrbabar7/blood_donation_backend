// HTTP layer for organization registration applications (feature F1). All rules live in
// services/organizations/applications.js; this file only maps requests and errors.
const svc = require("../services/organizations/applications");
const { DocumentError } = require("../services/organizations/documentStorage");
const { publicConfig } = require("../services/organizations/config");

const userIdOf = (req) => req.user._id || req.user.id;

function send(res, err) {
  if (err instanceof svc.ApplicationError || err instanceof DocumentError) {
    const body = { success: false, code: err.code, message: err.message };
    if (err.fields) body.errors = err.fields;
    return res.status(err.status).json(body);
  }
  console.error("organization application error:", err);
  return res.status(500).json({ success: false, code: "SERVER_ERROR", message: "Something went wrong. Please try again." });
}

const handle = (fn) => async (req, res) => {
  try {
    const out = await fn(req);
    res.status(out && out.__status ? out.__status : 200).json({ success: true, ...(out && out.body ? out.body : out) });
  } catch (err) {
    send(res, err);
  }
};

exports.getConfig = (req, res) => res.status(200).json({ success: true, config: publicConfig() });

exports.listApplications = handle(async (req) => ({ applications: await svc.listMine(userIdOf(req)) }));

exports.createApplication = handle(async (req) => ({
  __status: 201,
  body: { application: await svc.createApplication(req.user, { type: req.body && req.body.type }) },
}));

exports.getApplication = handle(async (req) => ({ application: await svc.getMine(userIdOf(req), req.params.id) }));

exports.saveSection = handle(async (req) => ({
  application: await svc.saveSection(userIdOf(req), req.params.id, req.params.section, req.body && req.body.data, {
    revision: req.body && req.body.revision,
  }),
}));

exports.uploadDocument = handle(async (req) => ({
  application: await svc.uploadDocument(userIdOf(req), req.params.id, req.params.kind, req.file),
}));

exports.removeDocument = handle(async (req) => ({
  application: await svc.removeDocument(userIdOf(req), req.params.id, req.params.documentId),
}));

exports.documentLink = handle(async (req) => ({
  link: require("../services/organizations/documentAccess").withUrl(await svc.documentLink(userIdOf(req), req.params.id, req.params.documentId), req),
}));
exports.legacyListings = handle(async (req) => ({ listings: await svc.legacyListingsFor(userIdOf(req), req.params.id) }));
exports.setLegacyListing = handle(async (req) => ({
  application: await svc.setLegacyListing(userIdOf(req), req.params.id, req.body && req.body.listingId),
}));
exports.viewDocument = (req, res) => require("../services/organizations/documentAccess").serve(req, res);

exports.submit = handle(async (req) => ({
  application: await svc.submit(userIdOf(req), req.params.id, {
    declarationAccepted: req.body && req.body.declarationAccepted,
    revision: req.body && req.body.revision,
  }),
}));

exports.withdraw = handle(async (req) => ({ application: await svc.withdraw(userIdOf(req), req.params.id) }));

exports.discard = handle(async (req) => svc.discardDraft(userIdOf(req), req.params.id));

exports.sendError = send;
