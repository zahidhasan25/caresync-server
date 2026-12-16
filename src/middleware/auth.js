// Challenge 3: role-based token middleware.
// Verifies the JWT (httpOnly cookie OR Authorization: Bearer header),
// loads the current user, and rejects with 401 (not logged in) /
// 403 (logged in but wrong role or suspended).
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { collection } = require("../db");
const { publicUser } = require("../utils");

let ephemeralSecret = null;
function jwtSecret() {
  const configured = process.env.JWT_SECRET;
  if (configured && !configured.includes("change")) return configured;
  if (process.env.NODE_ENV === "production") {
    // A known default secret would let anyone forge an admin token.
    // Use a random per-instance secret instead (sessions may reset on
    // cold start until JWT_SECRET is set in the hosting dashboard).
    if (!ephemeralSecret) ephemeralSecret = crypto.randomBytes(32).toString("hex");
    return ephemeralSecret;
  }
  return configured || "caresync-dev-secret-change-me";
}

function signToken(user) {
  return jwt.sign(
    { sub: user._id, email: user.email, role: user.role, name: user.name },
    jwtSecret(),
    { expiresIn: process.env.JWT_EXPIRES_IN || "7d" }
  );
}

function cookieOptions() {
  const production = process.env.NODE_ENV === "production";
  return {
    httpOnly: true,
    // Cross-site client/server in production needs SameSite=None + Secure;
    // locally Lax works over http://localhost.
    sameSite: production ? "none" : "lax",
    secure: production,
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: "/",
  };
}

function setAuthCookie(res, token) {
  res.cookie("token", token, cookieOptions());
}

function clearAuthCookie(res) {
  const { maxAge, ...opts } = cookieOptions();
  res.clearCookie("token", opts);
}

function extractToken(req) {
  // Bearer first: it is the token the client most recently received at
  // login. A stale cookie from a previous account must not shadow it
  // (third-party-cookie lesson from the previous assignment).
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ") && header.slice(7)) return header.slice(7);
  if (req.cookies && req.cookies.token) return req.cookies.token;
  return null;
}

async function verifyToken(req, res, next) {
  try {
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({ success: false, message: "Unauthorized: please log in first." });
    }
    let payload;
    try {
      payload = jwt.verify(token, jwtSecret(), { algorithms: ["HS256"] });
    } catch {
      return res.status(401).json({ success: false, message: "Unauthorized: invalid or expired token." });
    }
    const user = await collection("users").findOne({ _id: payload.sub });
    if (!user) {
      return res.status(401).json({ success: false, message: "Unauthorized: account no longer exists." });
    }
    if (user.status === "suspended") {
      return res.status(403).json({ success: false, message: "Forbidden: this account has been suspended by the admin." });
    }
    req.user = publicUser(user);
    next();
  } catch (err) {
    next(err);
  }
}

// Optional auth: attaches req.user when a valid token exists, never blocks.
async function optionalAuth(req, res, next) {
  try {
    const token = extractToken(req);
    if (token) {
      const payload = jwt.verify(token, jwtSecret(), { algorithms: ["HS256"] });
      const user = await collection("users").findOne({ _id: payload.sub });
      if (user && user.status !== "suspended") req.user = publicUser(user);
    }
  } catch {
    // ignore invalid tokens on public routes
  }
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: "Unauthorized: please log in first." });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Forbidden: this action requires role ${roles.join(" or ")}.`,
      });
    }
    next();
  };
}

module.exports = {
  signToken,
  setAuthCookie,
  clearAuthCookie,
  verifyToken,
  optionalAuth,
  requireRole,
};
