// The one rule every part of the platform uses to decide whether an organization is live
// (feature F2). Only a verified organization counts: under review, rejected, suspended and
// withdrawn ones never appear in discovery, accept reservations or act for the public.
const Organization = require("../../models/organizationModel");

const ACTIVE_STATUS = "verified";

function isOrganizationActive(org) {
  return !!org && org.status === ACTIVE_STATUS;
}

/** Mongo filter for organizations that may be shown or used publicly. */
function activeOrganizationFilter(extra = {}) {
  return { ...extra, status: ACTIVE_STATUS };
}

async function requireActiveOrganization(id) {
  const org = await Organization.findById(id).select("status").lean();
  return isOrganizationActive(org) ? org : null;
}

module.exports = { ACTIVE_STATUS, isOrganizationActive, activeOrganizationFilter, requireActiveOrganization };
