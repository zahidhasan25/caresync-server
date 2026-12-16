// CareSync server entry point.
// Express + MongoDB Atlas (native driver) + JWT auth.
// Runs locally with `npm start` and on Vercel through api/index.js.
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");

const { connect, dbMode } = require("./src/db");
const { seed } = require("./src/seed");
const authRoutes = require("./src/routes/auth");
const { doctorsRouter, listDepartments } = require("./src/routes/doctors");
const slotsRoutes = require("./src/routes/slots");
const appointmentsRoutes = require("./src/routes/appointments");
const analyticsRoutes = require("./src/routes/analytics");
const adminRoutes = require("./src/routes/admin");
const paymentsRoutes = require("./src/routes/payments");
const aiRoutes = require("./src/routes/ai");
const extrasRoutes = require("./src/routes/extras");

const app = express();

// Connect + seed once; every request waits for this on serverless cold starts.
let initPromise = null;
function init() {
  if (!initPromise) {
    initPromise = (async () => {
      await connect();
      await seed();
    })();
  }
  return initPromise;
}

const allowedOrigins = [
  process.env.CLIENT_URL,
  "http://localhost:3000",
  "http://127.0.0.1:3000",
].filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      // Allow non-browser clients (no Origin) and configured/local origins.
      let isVercel = false;
      try { isVercel = Boolean(origin) && /\.vercel\.app$/.test(new URL(origin).hostname); } catch { isVercel = false; }
      if (!origin || allowedOrigins.includes(origin) || isVercel) {
        return callback(null, true);
      }
      return callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    credentials: true,
  })
);
app.use(express.json());
app.use(express.urlencoded({ extended: true })); // SSLCommerz callbacks post form data
app.use(cookieParser());
app.use(async (req, res, next) => {
  try {
    await init();
    next();
  } catch (err) {
    next(err);
  }
});

// Health / root
app.get("/", (req, res) => {
  res.json({
    success: true,
    name: "CareSync API",
    message: "CareSync telehealth & specialist booking server is running.",
    db: dbMode(),
    endpoints: [
      "/api/health", "/api/auth/*", "/api/doctors", "/api/departments",
      "/api/slots/*", "/api/appointments/*", "/api/payments/*",
      "/api/analytics/*", "/api/admin/*", "/api/ai/health-assistant",
      "/api/wishlist", "/api/contact", "/api/users/me",
    ],
  });
});
app.get("/api/health", (req, res) => {
  res.json({ success: true, status: "ok", db: dbMode(), time: new Date().toISOString() });
});

app.use("/api/auth", authRoutes);
app.use("/api/doctors", doctorsRouter);
app.get("/api/departments", listDepartments);
app.use("/api/slots", slotsRoutes);
app.use("/api/appointments", appointmentsRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/payments", paymentsRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api", extrasRoutes);

// 404 + error handlers (JSON always, so the client can toast the message)
app.use((req, res) => {
  res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.originalUrl}` });
});
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error("[error]", err.message);
  res.status(err.status || 500).json({
    success: false,
    message: err.message || "Internal server error.",
  });
});

if (require.main === module) {
  const port = process.env.PORT || 5000;
  init().then(() => {
    app.listen(port, () => {
      console.log(`[server] CareSync server running on http://localhost:${port}`);
      console.log(`[server] Database mode: ${dbMode()}`);
      console.log(`[server] Client URL: ${process.env.CLIENT_URL || "http://localhost:3000"}`);
    });
  });
}

module.exports = app;
