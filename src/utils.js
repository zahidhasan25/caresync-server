// Small shared helpers.

function publicUser(user) {
  if (!user) return null;
  const { passwordHash, ...rest } = user;
  return rest;
}

function isValidPassword(password) {
  return (
    typeof password === "string" &&
    password.length >= 6 &&
    /[A-Z]/.test(password) &&
    /[a-z]/.test(password)
  );
}

const PASSWORD_RULE =
  "Password must be at least 6 characters and include at least one uppercase and one lowercase letter.";

// "10:30" -> minutes since midnight, null when invalid.
function timeToMinutes(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time || ""));
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function timesOverlap(startA, endA, startB, endB) {
  const a1 = timeToMinutes(startA);
  const a2 = timeToMinutes(endA);
  const b1 = timeToMinutes(startB);
  const b2 = timeToMinutes(endB);
  if ([a1, a2, b1, b2].some((v) => v === null)) return false;
  return a1 < b2 && b1 < a2;
}

function isValidDateString(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  // Reject impossible calendar dates such as 2027-02-30.
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const DEPARTMENTS = [
  "Cardiology", "Neurology", "Pediatrics",
  "Dermatology", "Orthopedics", "General Medicine",
];

// Only real strings survive: objects/arrays from JSON bodies must never be
// stored (they break the client render and can act as Mongo operators).
function cleanString(value, max = 200) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function isValidImageUrl(value) {
  if (!value) return true;
  if (typeof value !== "string" || value.length > 1000) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function validFee(value, fallback = null) {
  const fee = Number(value);
  return Number.isFinite(fee) && fee > 0 && fee <= 100000 ? Math.round(fee) : fallback;
}

// Minutes since midnight in Asia/Dhaka right now.
function nowMinutesDhaka() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const h = Number(parts.find((p) => p.type === "hour")?.value || 0) % 24;
  const m = Number(parts.find((p) => p.type === "minute")?.value || 0);
  return h * 60 + m;
}

// A slot today whose start time has already passed (Dhaka) is not bookable.
function isPastSlot(date, startTime) {
  if (!isValidDateString(date)) return true;
  if (date < todayDhaka()) return true;
  if (date > todayDhaka()) return false;
  const start = timeToMinutes(startTime);
  return start === null || start <= nowMinutesDhaka();
}

// Tiny in-process mutex: serialises check-then-insert sequences that the
// unique indexes alone cannot cover (overlap checks, duplicate bookings).
function makeMutex() {
  let chain = Promise.resolve();
  return (fn) => {
    const run = () => fn();
    const result = chain.then(run, run);
    chain = result.catch(() => {});
    return result;
  };
}

// Today in Asia/Dhaka as YYYY-MM-DD. Servers (Vercel) run in UTC, so using
// toISOString() would give yesterday's date during BD early morning and
// seed/show already-past slots.
function todayDhaka() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());
}

// Date string (YYYY-MM-DD) offset from today (Dhaka), for seed slots.
function dateOffset(days) {
  const d = new Date(`${todayDhaka()}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isPastDate(date) {
  return isValidDateString(date) && date < todayDhaka();
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

module.exports = {
  DEPARTMENTS,
  cleanString,
  isValidImageUrl,
  validFee,
  nowMinutesDhaka,
  isPastSlot,
  makeMutex,
  publicUser,
  isValidPassword,
  PASSWORD_RULE,
  timeToMinutes,
  timesOverlap,
  isValidDateString,
  todayDhaka,
  dateOffset,
  isPastDate,
  escapeRegex,
};
