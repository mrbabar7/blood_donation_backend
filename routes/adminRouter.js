const express = require("express");
const router = express.Router();
const { protectAdmin, requirePermission } = require("../middlewares/adminAuthMiddleware");
const { PERMISSIONS } = require("../config/adminPermissions");

const { bootstrapFirstAdmin, adminLogin, getMe, setupTwoFactor, confirmTwoFactor, disableTwoFactor } = require("../controllers/admin/adminAuthController");
const { getDashboard } = require("../controllers/admin/dashboardController");
const {
  listDonors, getDonorDetail, updateDonorControls, flagDonor, suspendDonor, reinstateDonor,
} = require("../controllers/admin/donorsController");
const { listRequests, getRequestDetail, rebroadcastRequest } = require("../controllers/admin/requestsController");
const { listV2Requests, getV2RequestDetail, getV2Counters } = require("../controllers/admin/lifecycleRequestsController");
const lifecycleCases = require("../controllers/admin/lifecycleCasesController");
const { evidenceUpload } = require("../middlewares/evidenceUpload");
const { getVerificationQueue, approveVerification, rejectVerification } = require("../controllers/admin/verificationController");
const { getAdminRegions, createRegion, updateRegion, deleteRegion } = require("../controllers/admin/regionsController");
const { getAuditLog } = require("../controllers/admin/auditLogController");
const { listAll, getEntry, updateEntry, deleteEntry, suspendEntry, restoreEntry, bulk: bulkDirectory } = require("../controllers/admin/directoriesController");
const {
  listConversations, getThread, reply, markResolved, reopen, addNote, updateConversation, startConversation,
  getStats: getSupportStats, listCanned, createCanned, updateCanned, deleteCanned, listAgents,
} = require("../controllers/admin/supportController");
const {
  listUsers, getSummary: getUsersSummary, getUser, banUser, unbanUser, forceLogout, notifyUser, saveNotes,
} = require("../controllers/admin/usersController");
const { listReviews, setReviewPublished, deleteReview, getOverview: getContentOverview } = require("../controllers/admin/contentController");
const { getLive } = require("../controllers/admin/liveController");
const { getAnalytics } = require("../controllers/admin/analyticsController");
const { sendAnnouncement, listBroadcasts, previewAudience } = require("../controllers/admin/broadcastsController");
const { listPages, getPage, upsertPage } = require("../controllers/admin/cmsController");
const {
  listTeam, inviteTeamMember, updateTeamMember, removeTeamMember, resetPassword, forceLogout: forceLogoutAdmin, memberActivity,
  createRole, updateRole, deleteRole,
} = require("../controllers/admin/teamController");
const chatMonitor = require("../controllers/admin/chatMonitorController");
const supportCalls = require("../controllers/admin/supportCallsController");
const { getSettings, updateSettings } = require("../controllers/admin/settingsController");
const {
  getOverview, listPageMeta, upsertPageMeta, deletePageMeta, listRedirects, createRedirect, deleteRedirect,
} = require("../controllers/admin/seoController");
const { getSecurityOverview, addAllowlistEntry, removeAllowlistEntry } = require("../controllers/admin/securityController");
const { getPublicFlags, listFlags, upsertFlag, deleteFlag } = require("../controllers/admin/featureFlagsController");
const { getPrivacyOverview, logDataRequest, fulfillDataRequest } = require("../controllers/admin/privacyController");
const {
  getFraudOverview,
  mergeDonors,
} = require("../controllers/admin/fraudController");
const { getPlatformHealth, createIncident, resolveIncident } = require("../controllers/admin/platformHealthController");
const { listBackups, triggerBackup } = require("../controllers/admin/backupsController");
const {
  listAnnouncements, getAnnouncement, createAnnouncement, updateAnnouncement, toggleAnnouncement, deleteAnnouncement,
} = require("../controllers/admin/announcementsController");
const reviewsAdmin = require("../controllers/admin/reviewsAdminController");
const { cacheHandler } = require("../utils/cacheHandler");
const notificationsAdmin = require("../controllers/admin/notificationsController");
const emailAdmin = require("../controllers/admin/emailController");
const { getOverview: getCommunityOverview } = require("../controllers/admin/communityController");

// ---- Auth (unauthenticated) ----
router.post("/auth/bootstrap", bootstrapFirstAdmin);
router.post("/auth/login", adminLogin);

router.use(protectAdmin);

router.get("/auth/me", getMe);
router.post("/auth/2fa/setup", setupTwoFactor);
router.post("/auth/2fa/confirm", confirmTwoFactor);
router.post("/auth/2fa/disable", disableTwoFactor);
router.get("/dashboard", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), getDashboard);

// Donors
router.get("/donors", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), listDonors);
router.get("/donors/:id", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), getDonorDetail);
router.patch("/donors/:id/controls", requirePermission(PERMISSIONS.MANAGE_DONORS), updateDonorControls);
router.post("/donors/:id/flag", requirePermission(PERMISSIONS.MANAGE_DONORS), flagDonor);
router.post("/donors/:id/suspend", requirePermission(PERMISSIONS.MANAGE_DONORS), suspendDonor);
router.post("/donors/:id/reinstate", requirePermission(PERMISSIONS.MANAGE_DONORS), reinstateDonor);

// Requests
router.get("/requests", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), listRequests);
router.get("/requests/:id", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), getRequestDetail);
router.post("/requests/:id/rebroadcast", requirePermission(PERMISSIONS.SEND_BROADCASTS), rebroadcastRequest);
// New Request Lifecycle monitoring (read-only, Phase 1 Step 9)
router.get("/v2/requests", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), listV2Requests);
router.get("/v2/requests/:id", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), getV2RequestDetail);
router.get("/v2/counters", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), getV2Counters);
// New Request Lifecycle: Needs Attention cases, appeals, evidence, restrictions (FD 13)
const CASES = requirePermission(PERMISSIONS.HANDLE_CASES);
router.get("/v2/cases", CASES, lifecycleCases.listCases);
router.get("/v2/cases/:id", CASES, lifecycleCases.getCase);
router.post("/v2/cases/:id/assign", CASES, lifecycleCases.assignCase);
router.post("/v2/cases/:id/contacts", CASES, lifecycleCases.logContact);
router.post("/v2/cases/:id/evidence", CASES, evidenceUpload, lifecycleCases.addEvidence);
router.patch("/v2/cases/:id/evidence/:evidenceId", CASES, lifecycleCases.setEvidenceTier);
router.post("/v2/cases/:id/evidence/:evidenceId/open", CASES, lifecycleCases.openEvidence);
router.post("/v2/cases/:id/outcome", CASES, lifecycleCases.decideCase);
router.post("/v2/cases/:id/appeals/:appealId/decide", CASES, lifecycleCases.decideAppeal);
router.post("/v2/cases/:id/lift-presumed-rest", CASES, lifecycleCases.liftPresumedRest);
router.post("/v2/cases/:id/legal-hold", CASES, lifecycleCases.setLegalHold);
router.get("/v2/restrictions", CASES, lifecycleCases.listRestrictions);
router.post("/v2/restrictions/:id/lift", CASES, lifecycleCases.liftRestriction);
router.post("/v2/restrictions/:id/appeal-decision", CASES, lifecycleCases.decideRestrictionAppeal);

// Verification
router.get("/verification-queue", requirePermission(PERMISSIONS.APPROVE_VERIFICATION), getVerificationQueue);
router.post("/verification-queue/:type/:id/approve", requirePermission(PERMISSIONS.APPROVE_VERIFICATION), approveVerification);
router.post("/verification-queue/:type/:id/reject", requirePermission(PERMISSIONS.APPROVE_VERIFICATION), rejectVerification);

// Organization applications: review and verification (feature F2). Every action also
// requires being the reviewer who claimed the application (services/organizations/review.js).
const orgReview = require("../controllers/admin/organizationReviewController");
const canReview = requirePermission(PERMISSIONS.APPROVE_VERIFICATION);
router.get("/organization-applications/config", canReview, orgReview.config);
router.get("/organization-applications", canReview, orgReview.list);
router.get("/organization-applications/:id", canReview, orgReview.get);
router.get("/organization-applications/:id/documents/:documentId/link", canReview, orgReview.documentLink);
router.post("/organization-applications/:id/claim", canReview, orgReview.claim);
router.post("/organization-applications/:id/release", canReview, orgReview.release);
router.put("/organization-applications/:id/checks/:check", canReview, orgReview.setCheck);
router.post("/organization-applications/:id/video", canReview, orgReview.scheduleVideo);
router.post("/organization-applications/:id/video/outcome", canReview, orgReview.recordVideo);
router.post("/organization-applications/:id/corrections", canReview, orgReview.requestCorrections);
router.post("/organization-applications/:id/approve", canReview, orgReview.approve);
router.post("/organization-applications/:id/approve/confirm", canReview, orgReview.confirmApproval);
router.post("/organization-applications/:id/approve/cancel", canReview, orgReview.cancelApproval);
router.post("/organization-applications/:id/reject", canReview, orgReview.reject);
router.post("/organization-applications/:id/suspend", canReview, orgReview.suspend);
router.post("/organization-applications/:id/reinstate", canReview, orgReview.reinstate);

// Licence renewals and ownership transfers (F2).
const orgRequests = require("../controllers/admin/organizationRequestsController");
router.get("/organization-requests", canReview, orgRequests.list);
router.get("/organization-requests/:id", canReview, orgRequests.get);
router.get("/organization-requests/:id/files/:fileId/link", canReview, orgRequests.fileLink);
router.post("/organization-requests/:id/approve", canReview, orgRequests.approve);
router.post("/organization-requests/:id/approve/cancel", canReview, orgRequests.cancelApproval);
router.post("/organization-requests/:id/reject", canReview, orgRequests.reject);
router.post("/organizations/:orgId/ownership-transfer", canReview, orgRequests.startOwnershipTransfer);

// Oversight of verified blood banks: standing, branches, team, stock, reservations, and a
// report for a period (F9). Read-only.
const orgOversight = require("../controllers/admin/organizationOversightController");
router.get("/organization-oversight", canReview, orgOversight.list);
router.get("/organization-oversight/reservations", canReview, orgOversight.reservations);
router.get("/organization-oversight/report", canReview, orgOversight.report);
router.get("/organization-oversight/report.csv", canReview, orgOversight.reportCsv);
router.get("/organization-oversight/:orgId", canReview, orgOversight.detail);
// Oversight of verified ambulance services, and the platform check of each ambulance's
// Rescue 1122 registration (services/organizations/ambulanceOversight.js).
router.get("/ambulance-oversight", canReview, orgOversight.ambulanceList);
router.get("/ambulance-oversight/trips", canReview, orgOversight.ambulanceTrips);
router.get("/ambulance-oversight/vehicles", canReview, orgOversight.vehiclesToCheck);
router.post("/ambulance-oversight/vehicles/:vehicleId/verify", canReview, orgOversight.verifyVehicle);
router.get("/ambulance-oversight/:orgId", canReview, orgOversight.ambulanceDetail);
// Oversight of verified hospitals (services/organizations/hospitalOversight.js).
router.get("/hospital-oversight", canReview, orgOversight.hospitalList);
router.get("/hospital-oversight/requests", canReview, orgOversight.hospitalRequests);
router.get("/hospital-oversight/:orgId", canReview, orgOversight.hospitalDetail);
// Reports about service conversations (people and organizations). Opening one is audited.
const convAdmin = require("../controllers/conversationController");
router.get("/service-chat-reports", requirePermission(PERMISSIONS.MONITOR_CHATS), convAdmin.adminReports);
router.get("/service-chat-reports/:id", requirePermission(PERMISSIONS.MONITOR_CHATS), convAdmin.adminReport);
router.post("/service-chat-reports/:id/resolve", requirePermission(PERMISSIONS.MONITOR_CHATS), convAdmin.adminResolve);
router.get("/chat-images/:messageId", requirePermission(PERMISSIONS.MONITOR_CHATS), require("../controllers/chatContextController").adminImage);

// Directory management (ongoing, all statuses — not just new submissions)
router.get("/directories/:type", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), listAll);
router.get("/directories/:type/:id", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), getEntry);
router.put("/directories/:type/:id", requirePermission(PERMISSIONS.MANAGE_DIRECTORIES), updateEntry);
router.post("/directories/:type/bulk", requirePermission(PERMISSIONS.MANAGE_DIRECTORIES), bulkDirectory);
router.post("/directories/:type/:id/suspend", requirePermission(PERMISSIONS.MANAGE_DIRECTORIES), suspendEntry);
router.post("/directories/:type/:id/restore", requirePermission(PERMISSIONS.MANAGE_DIRECTORIES), restoreEntry);
router.delete("/directories/:type/:id", requirePermission(PERMISSIONS.MANAGE_DIRECTORIES), deleteEntry);

// Regions
router.get("/regions", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), getAdminRegions);
router.post("/regions", requirePermission(PERMISSIONS.MANAGE_REGIONS), createRegion);
router.put("/regions/:id", requirePermission(PERMISSIONS.MANAGE_REGIONS), updateRegion);
router.delete("/regions/:id", requirePermission(PERMISSIONS.MANAGE_REGIONS), deleteRegion);

// Support inbox
router.get("/support/conversations", requirePermission(PERMISSIONS.SUPPORT_INBOX), listConversations);
router.get("/support/conversations/:userId", requirePermission(PERMISSIONS.SUPPORT_INBOX), getThread);
router.post("/support/conversations/:userId/reply", requirePermission(PERMISSIONS.SUPPORT_INBOX), reply);
router.post("/support/conversations/:userId/resolve", requirePermission(PERMISSIONS.SUPPORT_INBOX), markResolved);
router.post("/support/conversations/:userId/reopen", requirePermission(PERMISSIONS.SUPPORT_INBOX), reopen);
router.post("/support/conversations/:userId/note", requirePermission(PERMISSIONS.SUPPORT_INBOX), addNote);
router.patch("/support/conversations/:userId", requirePermission(PERMISSIONS.SUPPORT_INBOX), updateConversation);
router.post("/support/start", requirePermission(PERMISSIONS.SUPPORT_INBOX), startConversation);
router.get("/support/stats", requirePermission(PERMISSIONS.SUPPORT_INBOX), getSupportStats);
router.get("/support/agents", requirePermission(PERMISSIONS.SUPPORT_INBOX), listAgents);
router.get("/support/canned", requirePermission(PERMISSIONS.SUPPORT_INBOX), listCanned);
router.post("/support/canned", requirePermission(PERMISSIONS.SUPPORT_INBOX), createCanned);
router.put("/support/canned/:id", requirePermission(PERMISSIONS.SUPPORT_INBOX), updateCanned);
router.delete("/support/canned/:id", requirePermission(PERMISSIONS.SUPPORT_INBOX), deleteCanned);

// Users (every account — seekers and donors alike)
router.get("/users", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), listUsers);
router.get("/users/summary", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), getUsersSummary);
router.get("/users/:id", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), getUser);
router.post("/users/:id/ban", requirePermission(PERMISSIONS.MANAGE_DONORS), banUser);
router.post("/users/:id/unban", requirePermission(PERMISSIONS.MANAGE_DONORS), unbanUser);
router.post("/users/:id/force-logout", requirePermission(PERMISSIONS.MANAGE_DONORS), forceLogout);
router.post("/users/:id/notify", requirePermission(PERMISSIONS.SEND_BROADCASTS), notifyUser);
router.patch("/users/:id/notes", requirePermission(PERMISSIONS.MANAGE_DONORS), saveNotes);

// Live counters (sidebar badges, dashboard strip)
router.get("/live", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), getLive);

// Reviews moderation + content hub counts
// Full review moderation (approve / reject / edit / reply / bulk). The three original routes keep their
// paths and response shape; reviewsAdminController answers them with a superset.
router.get("/reviews", requirePermission(PERMISSIONS.MANAGE_CONTENT), reviewsAdmin.listReviews);
router.post("/reviews/bulk", requirePermission(PERMISSIONS.MANAGE_CONTENT), reviewsAdmin.bulk);
router.patch("/reviews/:id/publish", requirePermission(PERMISSIONS.MANAGE_CONTENT), reviewsAdmin.setReviewPublished);
router.post("/reviews/:id/approve", requirePermission(PERMISSIONS.MANAGE_CONTENT), reviewsAdmin.approve);
router.post("/reviews/:id/reject", requirePermission(PERMISSIONS.MANAGE_CONTENT), reviewsAdmin.reject);
router.patch("/reviews/:id", requirePermission(PERMISSIONS.MANAGE_CONTENT), reviewsAdmin.edit);
router.post("/reviews/:id/reply", requirePermission(PERMISSIONS.MANAGE_CONTENT), reviewsAdmin.reply);
router.delete("/reviews/:id/reply", requirePermission(PERMISSIONS.MANAGE_CONTENT), reviewsAdmin.deleteReply);
router.delete("/reviews/:id", requirePermission(PERMISSIONS.MANAGE_CONTENT), reviewsAdmin.deleteReview);
router.get("/content/overview", requirePermission(PERMISSIONS.MANAGE_CONTENT), getContentOverview);

// Analytics
router.get("/analytics", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), cacheHandler(() => "admin:analytics", Number(process.env.ADMIN_ANALYTICS_CACHE_MS) || 60000, getAnalytics));

// Announcements
router.post("/broadcasts/announcement", requirePermission(PERMISSIONS.SEND_BROADCASTS), sendAnnouncement);
router.post("/broadcasts/preview", requirePermission(PERMISSIONS.SEND_BROADCASTS), previewAudience);
router.get("/broadcasts", requirePermission(PERMISSIONS.SEND_BROADCASTS), listBroadcasts);

// CMS
router.get("/cms/pages", requirePermission(PERMISSIONS.MANAGE_CONTENT), listPages);
router.get("/cms/pages/:slug", requirePermission(PERMISSIONS.MANAGE_CONTENT), getPage);
router.put("/cms/pages/:slug", requirePermission(PERMISSIONS.MANAGE_CONTENT), upsertPage);

// Team & roles
router.get("/team", requirePermission(PERMISSIONS.MANAGE_TEAM), listTeam);
router.post("/team/invite", requirePermission(PERMISSIONS.MANAGE_TEAM), inviteTeamMember);
router.patch("/team/:id", requirePermission(PERMISSIONS.MANAGE_TEAM), updateTeamMember);
router.put("/team/:id", requirePermission(PERMISSIONS.MANAGE_TEAM), updateTeamMember);
router.delete("/team/:id", requirePermission(PERMISSIONS.MANAGE_TEAM), removeTeamMember);
router.post("/team/:id/reset-password", requirePermission(PERMISSIONS.MANAGE_TEAM), resetPassword);
router.post("/team/:id/force-logout", requirePermission(PERMISSIONS.MANAGE_TEAM), forceLogoutAdmin);
router.get("/team/:id/activity", requirePermission(PERMISSIONS.MANAGE_TEAM), memberActivity);
router.post("/roles", requirePermission(PERMISSIONS.MANAGE_TEAM), createRole);
router.put("/roles/:id", requirePermission(PERMISSIONS.MANAGE_TEAM), updateRole);
router.delete("/roles/:id", requirePermission(PERMISSIONS.MANAGE_TEAM), deleteRole);

// Chat monitoring (read conversations, flags, auto-moderation rules)
router.get("/chats", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.listConversations);
router.get("/chats/:requestId", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.getConversation);
router.delete("/chat-messages/:id", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.deleteMessage);
router.post("/chat-messages/flag", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.flagMessage);
router.get("/chat-flags", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.listFlags);
router.post("/chat-flags/bulk-dismiss", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.bulkDismiss);
router.post("/chat-flags/:id/resolve", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.resolveFlag);
router.post("/chat-users/:id/mute", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.muteChatUser);
router.post("/chat-users/:id/unmute", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.unmuteChatUser);
router.post("/chat-users/:id/warn", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.warnChatUser);
router.get("/chat-rules", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.getRules);
router.put("/chat-rules", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.updateRules);
router.get("/chat-stats", requirePermission(PERMISSIONS.MONITOR_CHATS), chatMonitor.getStats);

// In-app support calls
router.get("/support-calls", requirePermission(PERMISSIONS.SUPPORT_CALLS), supportCalls.listCalls);
router.get("/support-calls/stats", requirePermission(PERMISSIONS.SUPPORT_CALLS), supportCalls.getStats);
router.get("/support-calls/ice-config", requirePermission(PERMISSIONS.SUPPORT_CALLS), supportCalls.getIceConfig);
router.get("/support-calls/caller/:userId", requirePermission(PERMISSIONS.SUPPORT_CALLS), supportCalls.getCallerContext);
router.get("/support-calls/:id", requirePermission(PERMISSIONS.SUPPORT_CALLS), supportCalls.getCall);
router.patch("/support-calls/:id", requirePermission(PERMISSIONS.SUPPORT_CALLS), supportCalls.updateCall);
router.post("/support-calls/:id/callback", requirePermission(PERMISSIONS.SUPPORT_CALLS), supportCalls.callbackNotice);

// Settings
router.get("/settings", requirePermission(PERMISSIONS.EDIT_SETTINGS), getSettings);
router.put("/settings", requirePermission(PERMISSIONS.EDIT_SETTINGS), updateSettings);

// SEO
router.get("/seo/overview", requirePermission(PERMISSIONS.MANAGE_CONTENT), getOverview);
router.get("/seo/pages", requirePermission(PERMISSIONS.MANAGE_CONTENT), listPageMeta);
router.put("/seo/pages", requirePermission(PERMISSIONS.MANAGE_CONTENT), upsertPageMeta);
router.delete("/seo/pages/:id", requirePermission(PERMISSIONS.MANAGE_CONTENT), deletePageMeta);
router.get("/seo/redirects", requirePermission(PERMISSIONS.MANAGE_CONTENT), listRedirects);
router.post("/seo/redirects", requirePermission(PERMISSIONS.MANAGE_CONTENT), createRedirect);
router.delete("/seo/redirects/:id", requirePermission(PERMISSIONS.MANAGE_CONTENT), deleteRedirect);

// Security
router.get("/security", requirePermission(PERMISSIONS.MANAGE_SECURITY), getSecurityOverview);
router.post("/security/allowlist", requirePermission(PERMISSIONS.MANAGE_SECURITY), addAllowlistEntry);
router.delete("/security/allowlist/:id", requirePermission(PERMISSIONS.MANAGE_SECURITY), removeAllowlistEntry);

// Privacy & compliance
router.get("/privacy", requirePermission(PERMISSIONS.MANAGE_SECURITY), getPrivacyOverview);
router.post("/privacy/requests", requirePermission(PERMISSIONS.MANAGE_SECURITY), logDataRequest);
router.post("/privacy/requests/:id/fulfill", requirePermission(PERMISSIONS.MANAGE_SECURITY), fulfillDataRequest);

// Fraud & abuse
router.get("/fraud", requirePermission(PERMISSIONS.MANAGE_SECURITY), cacheHandler(() => "admin:fraud", 15000, getFraudOverview));
router.post("/fraud/merge", requirePermission(PERMISSIONS.MANAGE_DONORS), mergeDonors);

// Platform health
router.get("/health", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), getPlatformHealth);
router.post("/health/incidents", requirePermission(PERMISSIONS.MANAGE_SECURITY), createIncident);
router.post("/health/incidents/:id/resolve", requirePermission(PERMISSIONS.MANAGE_SECURITY), resolveIncident);

// Backups
router.get("/backups", requirePermission(PERMISSIONS.MANAGE_SECURITY), listBackups);
router.post("/backups/trigger", requirePermission(PERMISSIONS.MANAGE_SECURITY), triggerBackup);

// Feature flags
router.get("/feature-flags", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), listFlags);
router.put("/feature-flags", requirePermission(PERMISSIONS.EDIT_SETTINGS), upsertFlag);
router.delete("/feature-flags/:id", requirePermission(PERMISSIONS.EDIT_SETTINGS), deleteFlag);

router.get("/audit-log", requirePermission(PERMISSIONS.VIEW_DONORS_REQUESTS), getAuditLog);

// Announcements / promo popups (mobile app's home-open popup). Reuses
// MANAGE_CONTENT — the same permission that already governs the CMS pages
// above — since this is content in the same sense, just time-boxed and
// pushed as a popup instead of a static page.
router.get("/announcements", requirePermission(PERMISSIONS.MANAGE_CONTENT), listAnnouncements);
router.get("/announcements/:id", requirePermission(PERMISSIONS.MANAGE_CONTENT), getAnnouncement);
router.post("/announcements", requirePermission(PERMISSIONS.MANAGE_CONTENT), createAnnouncement);
router.put("/announcements/:id", requirePermission(PERMISSIONS.MANAGE_CONTENT), updateAnnouncement);
router.patch("/announcements/:id/toggle", requirePermission(PERMISSIONS.MANAGE_CONTENT), toggleAnnouncement);
router.post("/announcements/:id/republish", requirePermission(PERMISSIONS.MANAGE_CONTENT), require("../controllers/admin/announcementsController").republishAnnouncement);
router.delete("/announcements/:id", requirePermission(PERMISSIONS.MANAGE_CONTENT), deleteAnnouncement);

// ---- Notification center (every admin; the feed itself is filtered by the admin's permissions) ----
router.get("/notifications", notificationsAdmin.list);
router.get("/notifications/unread-count", notificationsAdmin.unreadCount);
router.post("/notifications/read-all", notificationsAdmin.markAllRead);
router.delete("/notifications", notificationsAdmin.clearRead);
router.post("/notifications/:id/read", notificationsAdmin.markRead);
router.delete("/notifications/:id", notificationsAdmin.dismiss);
router.get("/notification-preferences", notificationsAdmin.getPrefs);
router.put("/notification-preferences", notificationsAdmin.updatePrefs);

// ---- Email center ----
router.get("/email/settings", requirePermission(PERMISSIONS.EDIT_SETTINGS), emailAdmin.getSettings);
router.put("/email/settings", requirePermission(PERMISSIONS.EDIT_SETTINGS), emailAdmin.updateSettings);
router.post("/email/test-connection", requirePermission(PERMISSIONS.EDIT_SETTINGS), emailAdmin.testConnection);
router.post("/email/send-test", requirePermission(PERMISSIONS.EDIT_SETTINGS), emailAdmin.sendTest);
router.get("/email/log", requirePermission(PERMISSIONS.EDIT_SETTINGS), emailAdmin.getLog);
router.get("/email/templates", requirePermission(PERMISSIONS.MANAGE_CONTENT), emailAdmin.listTemplates);
router.get("/email/templates/:key", requirePermission(PERMISSIONS.MANAGE_CONTENT), emailAdmin.getTemplate);
router.put("/email/templates/:key", requirePermission(PERMISSIONS.MANAGE_CONTENT), emailAdmin.saveTemplate);
router.delete("/email/templates/:key/:lang", requirePermission(PERMISSIONS.MANAGE_CONTENT), emailAdmin.resetTemplate);
router.post("/email/templates/:key/preview", requirePermission(PERMISSIONS.MANAGE_CONTENT), emailAdmin.previewTemplate);
router.post("/email/templates/:key/send-test", requirePermission(PERMISSIONS.MANAGE_CONTENT), emailAdmin.sendTemplateTest);

// ---- Community hub ----
router.get("/community/overview", requirePermission(PERMISSIONS.MANAGE_CONTENT), cacheHandler(() => "admin:community", Number(process.env.ADMIN_COMMUNITY_CACHE_MS) || 30000, getCommunityOverview));

module.exports = router;
