// Authentication: register / login / logout / me + Google OAuth.
// Roles: admin (seeded only), operator (doctor/clinic), patient.
const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { collection, newId } = require("../db");
const { publicUser, isValidPassword, PASSWORD_RULE, DEPARTMENTS, cleanString, isValidImageUrl, validFee, makeMutex } = require("../utils");
const registerLock = makeMutex();
const { signToken, setAuthCookie, clearAuthCookie, verifyToken } = require("../middleware/auth");

const router = express.Router();

function clientUrl() {
  return (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
}
function serverUrl(req) {
  return (process.env.SERVER_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
}

function sendAuth(res, user, status = 200, message = "Success") {
  const token = signToken(user);
  setAuthCookie(res, token);
  // Token is also returned so the client can use Bearer auth if needed.
  res.status(status).json({ success: true, message, token, user: publicUser(user) });
}

// POST /api/auth/register { name, email, password, role: patient|operator, image?, department?, ... }
router.post("/register", (req, res, next) => registerLock(() => registerHandler(req, res, next)));
async function registerHandler(req, res, next) {
  try {
    const { password, role } = req.body || {};
    const name = cleanString(req.body?.name, 100);
    const email = cleanString(req.body?.email, 200).toLowerCase();
    const image = cleanString(req.body?.image, 1000);
    if (!name || !email || typeof password !== "string" || !password) {
      return res.status(400).json({ success: false, message: "Name, email and password are required." });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: "Please provide a valid email address." });
    }
    if (!isValidImageUrl(image)) {
      return res.status(400).json({ success: false, message: "Profile image must be a valid http(s) URL." });
    }
    if (!isValidPassword(password)) {
      return res.status(400).json({ success: false, message: PASSWORD_RULE });
    }
    // Admin can never self-register; only patient or operator.
    const safeRole = role === "operator" ? "operator" : "patient";
    const users = collection("users");
    const existing = await users.findOne({ email });
    if (existing) {
      return res.status(409).json({ success: false, message: "An account with this email already exists. Please log in." });
    }
    const user = {
      _id: newId(),
      name,
      email,
      passwordHash: bcrypt.hashSync(password, 10),
      role: safeRole,
      image: image || "",
      phone: cleanString(req.body.phone, 30),
      bio: cleanString(req.body.bio, 1000),
      status: "active",
      provider: "local",
      createdAt: new Date().toISOString(),
    };
    try {
      await users.insertOne(user);
    } catch (err) {
      if (err.code === 11000) {
        return res.status(409).json({ success: false, message: "An account with this email already exists. Please log in." });
      }
      throw err;
    }

    // A new operator gets a doctor profile that stays "pending" until admin approval.
    if (safeRole === "operator") {
      await collection("doctors").insertOne({
        _id: newId(),
        userId: user._id,
        name: user.name,
        email: user.email,
        department: DEPARTMENTS.includes(req.body.department) ? req.body.department : "General Medicine",
        specialty: cleanString(req.body.specialty, 120) || "General Physician",
        clinic: cleanString(req.body.clinic, 160) || "CareSync Partner Clinic",
        location: cleanString(req.body.location, 80) || "Dhaka",
        fee: validFee(req.body.fee, 700),
        rating: 0,
        reviews: 0,
        experienceYears: Math.min(70, Math.max(0, Math.floor(Number(req.body.experienceYears)) || 1)),
        degree: cleanString(req.body.degree, 120) || "MBBS",
        registrationNo: cleanString(req.body.registrationNo, 60),
        image: user.image,
        bio: user.bio || "Registered specialist on CareSync.",
        verified: false,
        status: "pending",
        availableDays: ["Saturday", "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"],
        createdAt: user.createdAt,
      });
    }
    sendAuth(res, user, 201, "Registration successful.");
  } catch (err) {
    next(err);
  }
}

// POST /api/auth/login { email, password }
router.post("/login", async (req, res, next) => {
  try {
    const { password } = req.body || {};
    const email = cleanString(req.body?.email, 200).toLowerCase();
    if (!email || typeof password !== "string" || !password) {
      return res.status(400).json({ success: false, message: "Email and password are required." });
    }
    const user = await collection("users").findOne({ email });
    if (!user || !user.passwordHash || !bcrypt.compareSync(password, user.passwordHash)) {
      return res.status(401).json({ success: false, message: "Invalid email or password." });
    }
    if (user.status === "suspended") {
      return res.status(403).json({ success: false, message: "This account has been suspended by the admin." });
    }
    sendAuth(res, user, 200, "Login successful.");
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/logout
router.post("/logout", (req, res) => {
  clearAuthCookie(res);
  res.json({ success: true, message: "Logged out successfully." });
});

// GET /api/auth/me
router.get("/me", verifyToken, (req, res) => {
  res.json({ success: true, user: req.user });
});

// --- Google OAuth ---
// GET /api/auth/google -> redirect to Google consent screen
router.get("/google", (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId || !process.env.GOOGLE_CLIENT_SECRET) {
    return res.status(500).json({
      success: false,
      message: "Google login is not configured yet. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET on the server.",
    });
  }
  const state = crypto.randomBytes(16).toString("hex");
  res.cookie("oauth_state", state, {
    httpOnly: true,
    // Cross-site in production (client/server on different domains):
    // SameSite=None + Secure so the state cookie survives the Google
    // redirect back to this server. Lax is fine for localhost.
    sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 10 * 60 * 1000,
    path: "/",
  });
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${serverUrl(req)}/api/auth/google/callback`,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

// GET /api/auth/google/callback?code=...&state=...
router.get("/google/callback", async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!code || !state || state !== req.cookies.oauth_state) {
      return res.redirect(`${clientUrl()}/login?error=google_state_mismatch`);
    }
    res.clearCookie("oauth_state", {
      path: "/",
      httpOnly: true,
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      secure: process.env.NODE_ENV === "production",
    });

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(15000),
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${serverUrl(req)}/api/auth/google/callback`,
        grant_type: "authorization_code",
      }),
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      console.error("[google] token exchange failed:", tokenData.error || tokenRes.status);
      return res.redirect(`${clientUrl()}/login?error=google_token_failed`);
    }

    const profileRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
      signal: AbortSignal.timeout(15000),
    });
    const profile = await profileRes.json();
    if (!profile.email || profile.email_verified === false) {
      // Never auto-link an unverified Google email to an existing account.
      return res.redirect(`${clientUrl()}/login?error=google_no_email`);
    }

    const users = collection("users");
    let user = await users.findOne({ email: profile.email.toLowerCase() });
    if (!user) {
      user = {
        _id: newId(),
        name: cleanString(profile.name, 100) || profile.email.split("@")[0],
        email: profile.email.toLowerCase(),
        passwordHash: null,
        role: "patient",
        image: isValidImageUrl(profile.picture) ? profile.picture : "",
        phone: "",
        bio: "",
        status: "active",
        provider: "google",
        createdAt: new Date().toISOString(),
      };
      try {
      await users.insertOne(user);
    } catch (err) {
      if (err.code === 11000) {
        return res.status(409).json({ success: false, message: "An account with this email already exists. Please log in." });
      }
      throw err;
    }
    }
    if (user.status === "suspended") {
      return res.redirect(`${clientUrl()}/login?error=account_suspended`);
    }
    const token = signToken(user);
    setAuthCookie(res, token);
    // Also pass the JWT in the URL fragment (never sent to servers/logs)
    // as a fallback for browsers blocking the cross-site auth cookie.
    res.redirect(`${clientUrl()}/auth/callback?google=success#token=${token}`);
  } catch (err) {
    console.error("[google] callback error:", err.message);
    res.redirect(`${clientUrl()}/login?error=google_failed`);
  }
});

module.exports = router;
