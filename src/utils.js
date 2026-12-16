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
  return /^\d{4}-\d{2}-\d{2}$/.test(String(date || ""));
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
