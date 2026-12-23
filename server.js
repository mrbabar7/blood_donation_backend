const express = require("express");
require("dotenv").config();
// Must run BEFORE any model is compiled: live updates for the admin dashboard (global Mongoose plugin).
require("./services/adminRealtime");
const http = require("http");
const path = require("path");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const passport = require("passport");

const compression = require("compression");

const db = require("./config/db");
require("./config/firebaseAdmin");
const { initSocket } = require("./services/socketService");
const initChatCleanupCron = require("./services/chatCleanupCron");
const initDonorAvailabilityCron = require("./services/donorAvailabilityCron");
const initLicenceExpiryCron = require("./services/organizations/licenceExpiryCron");
const {
  initDonationLifecycleJobs,
} = require("./services/donationLifecycle/jobs");
const { startCallExpirySweeper } = require("./services/callLifecycleService");

// Routes
const route = require("./routes/authRouter");
const googleExchangeRouter = require("./routes/googleExchangeRouter");
const addressRouter = require("./routes/addressRouter");
const userRouter = require("./routes/userRouter");
const donorRoutes = require("./routes/donorRoutes");
const seekerRouter = require("./routes/seekerRouter");
const historyRouter = require("./routes/historyRouter");
const requestLifecycleRouter = require("./routes/requestLifecycleRouter");
const googleSignup = require("./routes/googleSignup");
const formRoutes = require("./routes/formRouter");

require("./config/passport");

const app = express();
const server = http.createServer(app);

const io = initSocket(server);
app.set("io", io);

app.set("trust proxy", 1);
app.use(compression());

const bigJson = express.json({ limit: "10mb" });
const smallJson = express.json({ limit: process.env.JSON_BODY_LIMIT || "1mb" });
const BIG_BODY_PREFIXES = [
  "/forms",
  "/user",
  "/chat",
  "/upload",
  "/admin",
  "/support",
  "/our-heroes",
  "/api/our-heroes",
];
app.use((req, res, next) => {
  const big = BIG_BODY_PREFIXES.some(
    (p) => req.path === p || req.path.startsWith(p + "/"),
  );
  return (big ? bigJson : smallJson)(req, res, next);
});
app.use(cookieParser());

app.use(
  "/images",
  cors(),
  express.static(path.join(__dirname, "public", "images"), {
    maxAge: "7d",
  }),
);

const { serveRedirects } = require("./middlewares/redirectMiddleware");
app.use(serveRedirects);

const allowedOrigins = [
  process.env.FRONTEND_URL_WEB,
  process.env.FRONTEND_URL_MOBILE,
  process.env.BACKEND_SERVER,
  // Admin dashboard origin(s) — comma-separated, e.g. https://admin.example.com
  ...String(process.env.ADMIN_DASHBOARD_URL || "")
    .split(",")
    .map((s) => s.trim()),
].filter(Boolean);

const isLocalDevOrigin = (origin) =>
  process.env.NODE_ENV !== "production" &&
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

app.use(
  cors({
    origin: function (origin, callback) {
      if (!origin) return callback(null, true);
      if (allowedOrigins.indexOf(origin) !== -1 || isLocalDevOrigin(origin)) {
        callback(null, true);
      } else {
        // Reject anything not in allowedOrigins.
        callback(new Error("Not allowed by CORS"));
      }
    },
    credentials: true,
    // PATCH is used by the admin dashboard (toggle, update, notes…).
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  }),
);

app.use(passport.initialize());

app.use("/health", (req, res) => {
  res.status(200).json({ message: "Health check passed!" });
});
// Readiness for load balancers / autoscalers: 503 while MongoDB is down or the server is
// draining for a restart, so traffic is routed to healthy instances only.
let draining = false;
app.use("/ready", (req, res) => {
  const dbUp = require("mongoose").connection.readyState === 1;
  if (draining || !dbUp)
    return res.status(503).json({ ready: false, db: dbUp, draining });
  res.status(200).json({ ready: true });
});

if (
  String(process.env.RUN_BACKGROUND_JOBS || "true").toLowerCase() !== "false"
) {
  initChatCleanupCron();
  initDonorAvailabilityCron();
  initLicenceExpiryCron();
}
// Durable 12-hour request expiry + "Mark Complete" reminders (services/donationLifecycle/).
initDonationLifecycleJobs();
// New Request Lifecycle deadlines (engine "v2"). Each tick does nothing while the
// REQUEST_LIFECYCLE_V2 switch is off.
require("./services/requestLifecycle/worker").initLifecycleV2Worker();
// Durable ring-window expiry: unanswered calls (45 s) become "missed", across restarts.
startCallExpirySweeper();

// Warm the custom-role permission cache (Team & roles).
require("./config/adminPermissions").refreshCustomRoles();
// Warm the Email center caches (SMTP saved from the dashboard, edited email templates).
require("./email-sender/emailConfig")
  .refresh()
  .catch(() => {});
require("./email-sender/customTemplates")
  .refresh()
  .catch(() => {});

// Maintenance mode (admin dashboard > App Control) — off by default, fails open.
app.use(require("./middlewares/maintenanceMiddleware"));
app.get(
  "/app-config",
  require("./controllers/appConfigController").getAppConfig,
);
app.use("/auth", route);
app.use("/addresses", addressRouter);
app.use("/user", userRouter);
app.use("/donors", donorRoutes);
app.use("/seeker", seekerRouter);
app.use("/history", historyRouter);
// New Request Lifecycle (Phase 1). Behind the REQUEST_LIFECYCLE_V2 switch, OFF by default.
app.use("/v2", requestLifecycleRouter);
app.use("/notifications", donorRoutes);
app.use("/forms", formRoutes);
app.use("/chat", require("./routes/chatRouter"));
app.use("/upload", require("./routes/uploadRouter"));
app.use("/calls", require("./routes/callRouter"));
app.use("/reviews", require("./routes/reviewRouter"));
app.use("/stats", require("./routes/statsRouter"));
app.use("/regions", require("./routes/regionsPublicRouter"));
app.use("/admin", require("./routes/adminRouter"));
app.use("/support", require("./routes/supportRouter"));
// Our Heroes: admin-managed directory. Also exposed under /api for API consumers.
const ourHeroesRouter = require("./routes/ourHeroesRouter");
app.use("/our-heroes", ourHeroesRouter);
app.use("/api/our-heroes", ourHeroesRouter);
app.use("/reservations", require("./routes/reservationRouter"));
app.use("/organizations", require("./routes/organizationRouter"));
app.use("/conversations", require("./routes/conversationRouter"));
app.use("/pages", require("./routes/publicPagesRouter"));
app.use("/announcements", require("./routes/announcementsPublicRouter"));
app.use("/", require("./routes/seoPublicRouter"));
app.use("/feature-flags", (req, res, next) => {
  if (req.method !== "GET") return next();
  require("./controllers/admin/featureFlagsController").getPublicFlags(
    req,
    res,
  );
});
app.use("/api/auth", googleExchangeRouter);
app.use("/api/auth", googleSignup);

const { log404 } = require("./middlewares/redirectMiddleware");
app.use(log404);

const PORT = process.env.PORT || 5000;

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.listen(PORT, () =>
  console.log(`Server running on http://localhost:${PORT}`),
);

let shuttingDown = false;
const shutdown = (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  draining = true;
  console.log(`${signal} received — shutting down gracefully`);
  const force = setTimeout(() => process.exit(1), 10_000);
  if (typeof force.unref === "function") force.unref();
  io.close(() => {
    server.close(() => {
      Promise.allSettled([
        require("mongoose").connection.close(),
        require("./config/redis").closeAll(),
      ]).finally(() => process.exit(0));
    });
  });
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});
