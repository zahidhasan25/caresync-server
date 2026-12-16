// Smoke test: boots the server in in-memory mode on a test port and
// exercises the main flows end to end. Run with `npm test`.
const { spawn } = require("child_process");
const path = require("path");

const PORT = 5055;
const BASE = `http://127.0.0.1:${PORT}`;
let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, extra = "") {
  if (condition) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`  FAIL  ${name} ${extra}`);
  }
}

async function req(method, url, { token, body } = {}) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, data, headers: res.headers };
}

function dateOffset(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function main() {
  const server = spawn("node", ["index.js"], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PORT: String(PORT),
      MONGODB_URI: "",
      JWT_SECRET: "smoke-test-secret",
      CLIENT_URL: "http://localhost:3000",
      GOOGLE_CLIENT_ID: "",
      GOOGLE_CLIENT_SECRET: "",
      SSLCOMMERZ_STORE_ID: "",
      SSLCOMMERZ_STORE_PASSWORD: "",
      GEMINI_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
  server.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

  try {
    check("server starts", await waitForServer());

    const health = await req("GET", "/api/health");
    check("health reports memory db mode", health.data.db === "memory", JSON.stringify(health.data));

    // --- Doctors / filtering / pagination (Challenge 4) ---
    const doctors = await req("GET", "/api/doctors?limit=50");
    check("doctors list returns 11 approved doctors", doctors.data.total === 11, `total=${doctors.data.total}`);
    const page2 = await req("GET", "/api/doctors?page=2&limit=5");
    check("pagination page 2 returns 5 with totalPages 3", page2.data.data.length === 5 && page2.data.totalPages === 3);
    const cardio = await req("GET", "/api/doctors?department=Cardiology");
    check("department filter Cardiology = 2", cardio.data.total === 2);
    const feeRange = await req("GET", "/api/doctors?minFee=1000&maxFee=1100&limit=50");
    check("fee range filter works", feeRange.data.data.every((d) => d.fee >= 1000 && d.fee <= 1100) && feeRange.data.total >= 3);
    const search = await req("GET", "/api/doctors?search=ariful");
    check("search filter finds Dr. Ariful", search.data.total === 1);
    const sorted = await req("GET", "/api/doctors?sort=fee-asc&limit=50");
    check("sort fee-asc ascending", sorted.data.data[0].fee <= sorted.data.data[1].fee);
    const featured = await req("GET", "/api/doctors/featured");
    check("featured doctors returned", featured.data.data.length >= 3 && featured.data.data.every((d) => d.verified));
    const departments = await req("GET", "/api/departments");
    check("6 departments with counts", departments.data.data.length === 6 && departments.data.data[0].doctorCount >= 1);

    // --- Auth ---
    const weak = await req("POST", "/api/auth/register", { body: { name: "Weak", email: "weak@test.com", password: "weakpass", role: "patient" } });
    check("weak password rejected (400)", weak.status === 400);
    const reg = await req("POST", "/api/auth/register", { body: { name: "Test Patient", email: "testpatient@test.com", password: "Test@123", role: "patient", image: "" } });
    check("patient register succeeds (201) with token", reg.status === 201 && Boolean(reg.data.token));
    check("auth cookie is httpOnly", (reg.headers.get("set-cookie") || "").includes("HttpOnly"));
    const patientToken = reg.data.token;
    const me = await req("GET", "/api/auth/me", { token: patientToken });
    check("me returns patient role", me.data.user.role === "patient");
    const adminSelfReg = await req("POST", "/api/auth/register", { body: { name: "Fake Admin", email: "fakeadmin@test.com", password: "Test@123", role: "admin" } });
    check("admin self-register downgraded to patient", adminSelfReg.data.user.role === "patient");
    const badLogin = await req("POST", "/api/auth/login", { body: { email: "patient@caresync.com", password: "Wrong@123" } });
    check("wrong password login rejected (401)", badLogin.status === 401);
    const demoPatient = await req("POST", "/api/auth/login", { body: { email: "patient@caresync.com", password: "Patient@123" } });
    check("demo patient login works", demoPatient.status === 200);
    const demoDoctor = await req("POST", "/api/auth/login", { body: { email: "doctor@caresync.com", password: "Doctor@123" } });
    check("demo doctor login works (operator)", demoDoctor.data.user.role === "operator");
    const doctorToken = demoDoctor.data.token;
    const admin = await req("POST", "/api/auth/login", { body: { email: "admin@caresync.com", password: "Admin@1234" } });
    check("admin login works", admin.data.user.role === "admin");
    const adminToken = admin.data.token;
    const google = await req("GET", "/api/auth/google");
    check("google login without keys gives clear 500", google.status === 500);

    // --- Middleware 401 / 403 (Challenge 3) ---
    const unauth = await req("GET", "/api/appointments/my");
    check("unauthenticated request gets 401", unauth.status === 401);
    const wrongRole = await req("POST", "/api/slots", { token: patientToken, body: { date: dateOffset(3), startTime: "09:00", endTime: "09:30" } });
    check("patient creating slot gets 403", wrongRole.status === 403);
    const patientAdmin = await req("GET", "/api/admin/users", { token: patientToken });
    check("patient hitting admin route gets 403", patientAdmin.status === 403);

    // --- Slots + overlap prevention ---
    const slotDate = dateOffset(10);
    const slot = await req("POST", "/api/slots", {
      token: doctorToken,
      body: { date: slotDate, startTime: "09:00", endTime: "09:30", fee: 1200, mode: "Online", doctorId: "FAKE-ID", doctorName: "Fake" },
    });
    check("operator creates slot (201)", slot.status === 201, JSON.stringify(slot.data));
    check("doctorId auto-injected, body value ignored", slot.data.data.doctorId !== "FAKE-ID" && slot.data.data.doctorName === "Dr. Ariful Islam");
    const overlap = await req("POST", "/api/slots", { token: doctorToken, body: { date: slotDate, startTime: "09:15", endTime: "09:45" } });
    check("overlapping slot rejected (409)", overlap.status === 409);
    const slotId = slot.data.data._id;

    // --- Booking + demo payment + double-booking (Challenge 2) ---
    const booking = await req("POST", "/api/appointments", { token: patientToken, body: { slotId, symptoms: "Chest discomfort" } });
    check("patient books slot (Pending/Unpaid)", booking.status === 201 && booking.data.data.status === "Pending");
    const appointmentId = booking.data.data._id;

    const reg2 = await req("POST", "/api/auth/register", { body: { name: "Second Patient", email: "second@test.com", password: "Test@123", role: "patient" } });
    const patient2Token = reg2.data.token;
    const booking2 = await req("POST", "/api/appointments", { token: patient2Token, body: { slotId } });
    check("second patient can hold pending booking before payment", booking2.status === 201);

    const payInit = await req("POST", "/api/payments/init", { token: patientToken, body: { appointmentId } });
    check("payment init returns labelled demo flow", payInit.data.demo === true && payInit.data.gateway === "demo");
    const payConfirm = await req("POST", "/api/payments/demo/confirm", { token: patientToken, body: { transactionId: payInit.data.transactionId } });
    check("demo payment confirms appointment", payConfirm.data.data.status === "Confirmed" && payConfirm.data.data.paymentStatus === "Paid");

    const reg3 = await req("POST", "/api/auth/register", { body: { name: "Third Patient", email: "third@test.com", password: "Test@123", role: "patient" } });
    const doubleBook = await req("POST", "/api/appointments", { token: reg3.data.token, body: { slotId } });
    check("double-booking confirmed slot rejected (409)", doubleBook.status === 409, JSON.stringify(doubleBook.data));

    const payInit2 = await req("POST", "/api/payments/init", { token: patient2Token, body: { appointmentId: booking2.data.data._id } });
    const payConfirm2 = await req("POST", "/api/payments/demo/confirm", { token: patient2Token, body: { transactionId: payInit2.data.transactionId } });
    check("second payment on confirmed slot rejected (409)", payConfirm2.status === 409);

    const history = await req("GET", "/api/payments/my", { token: patientToken });
    check("patient payment history has Paid record", history.data.data.some((p) => p.status === "Paid"));

    // --- Cancel flow ---
    const slot2 = await req("POST", "/api/slots", { token: doctorToken, body: { date: slotDate, startTime: "14:00", endTime: "14:30", fee: 1200, mode: "In-Person" } });
    const booking3 = await req("POST", "/api/appointments", { token: patientToken, body: { slotId: slot2.data.data._id } });
    const cancel = await req("PATCH", `/api/appointments/${booking3.data.data._id}/cancel`, { token: patientToken });
    check("patient cancels pending appointment", cancel.status === 200);
    const cancelAgain = await req("PATCH", `/api/appointments/${booking3.data.data._id}/cancel`, { token: patientToken });
    check("cancelling cancelled appointment rejected (400)", cancelAgain.status === 400);

    // --- Operator queue / status / prescription ---
    const queue = await req("GET", "/api/appointments/queue", { token: doctorToken });
    check("operator queue contains bookings", queue.data.data.some((a) => a._id === appointmentId));
    const badTransition = await req("PATCH", `/api/appointments/${appointmentId}/status`, { token: doctorToken, body: { status: "Completed" } });
    check("invalid status jump Confirmed->Completed rejected", badTransition.status === 400);
    const inProgress = await req("PATCH", `/api/appointments/${appointmentId}/status`, { token: doctorToken, body: { status: "In-Progress" } });
    check("operator moves Confirmed -> In-Progress", inProgress.status === 200);
    const prescription = await req("PATCH", `/api/appointments/${appointmentId}/prescription`, { token: doctorToken, body: { prescription: "Tab. Aspirin 75mg daily after meal.", notes: "ECG normal." } });
    check("operator writes prescription", prescription.data.data.prescription.includes("Aspirin"));
    const completed = await req("PATCH", `/api/appointments/${appointmentId}/status`, { token: doctorToken, body: { status: "Completed" } });
    check("operator moves In-Progress -> Completed", completed.status === 200);

    // --- Analytics (Challenge 1 shape) ---
    const opAnalytics = await req("GET", "/api/analytics/operator", { token: doctorToken });
    check("operator analytics revenue > 0 with monthly data",
      opAnalytics.data.data.totalRevenue > 0 && opAnalytics.data.data.monthly.length >= 1 && opAnalytics.data.data.averageRating === 4.9,
      JSON.stringify(opAnalytics.data.data));
    const adminAnalytics = await req("GET", "/api/analytics/admin", { token: adminToken });
    check("admin analytics totals present",
      adminAnalytics.data.data.totalRevenue > 0 && adminAnalytics.data.data.totalUsers >= 5 && adminAnalytics.data.data.topSpecialties.length >= 1);

    // --- Admin approval / suspend / transactions ---
    const pending = await req("GET", "/api/admin/doctors/pending", { token: adminToken });
    check("one pending doctor application seeded", pending.data.data.length === 1);
    const approve = await req("PATCH", `/api/admin/doctors/${pending.data.data[0]._id}/approve`, { token: adminToken });
    check("admin approves doctor (verified)", approve.data.data.status === "approved" && approve.data.data.verified === true);
    const doctorsAfter = await req("GET", "/api/doctors?limit=50");
    check("approved doctor now public (12 total)", doctorsAfter.data.total === 12);
    const transactions = await req("GET", "/api/admin/transactions", { token: adminToken });
    check("admin transaction audit lists payments", transactions.data.data.length >= 10);
    const suspend = await req("PATCH", `/api/admin/users/${reg3.data.user._id}/status`, { token: adminToken, body: { status: "suspended" } });
    check("admin suspends user", suspend.data.data.status === "suspended");
    const suspendedMe = await req("GET", "/api/auth/me", { token: reg3.data.token });
    check("suspended user blocked with 403", suspendedMe.status === 403);

    // --- AI assistant fallback ---
    const ai = await req("POST", "/api/ai/health-assistant", { body: { message: "I have chest pain and palpitation since yesterday" } });
    check("AI triage recommends Cardiology", ai.data.data.recommendedDepartment === "Cardiology");
    check("AI returns specialists + disclaimer", ai.data.data.suggestedSpecialists.length >= 1 && ai.data.data.disclaimer.includes("does not replace"));
    const aiSkin = await req("POST", "/api/ai/health-assistant", { body: { message: "My skin has a rash and itching" } });
    check("AI triage recommends Dermatology for rash", aiSkin.data.data.recommendedDepartment === "Dermatology");

    // --- Extras ---
    const doctorId = doctors.data.data[0]._id;
    const wish = await req("POST", "/api/wishlist", { token: patientToken, body: { doctorId } });
    check("wishlist add works", wish.status === 201);
    const wishList = await req("GET", "/api/wishlist", { token: patientToken });
    check("wishlist list returns doctor", wishList.data.data.length === 1 && Boolean(wishList.data.data[0].doctor));
    const wishRemove = await req("DELETE", `/api/wishlist/${doctorId}`, { token: patientToken });
    check("wishlist remove works", wishRemove.status === 200);
    const contact = await req("POST", "/api/contact", { body: { name: "Test", email: "test@test.com", subject: "Help", message: "Need support" } });
    check("contact ticket submitted", contact.status === 201);
    const profile = await req("PATCH", "/api/users/me", { token: patientToken, body: { phone: "+8801700000000", bio: "Updated bio" } });
    check("profile update works", profile.data.user.bio === "Updated bio");

    // --- Slot edit/delete guards ---
    const editSlot = await req("PATCH", `/api/slots/${slot2.data.data._id}`, { token: doctorToken, body: { fee: 1300 } });
    check("operator edits own slot fee", editSlot.data.data.fee === 1300);
    const deleteBooked = await req("DELETE", `/api/slots/${slotId}`, { token: doctorToken });
    check("slot with appointment history cannot be deleted (409)", deleteBooked.status === 409);

    // --- Audit regressions (StudioSpace lessons) ---
    const pastSlot = await req("POST", "/api/slots", {
      token: doctorToken,
      body: { date: dateOffset(-1), startTime: "09:00", endTime: "09:30", fee: 900, mode: "Online" },
    });
    check("past slot creation rejected (400)", pastSlot.status === 400);

    const auditSlot = await req("POST", "/api/slots", {
      token: doctorToken,
      body: { date: dateOffset(6), startTime: "08:00", endTime: "08:30", fee: 900, mode: "Online" },
    });
    check("audit slot created", auditSlot.status === 201, JSON.stringify(auditSlot.data));
    const auditBooking = await req("POST", "/api/appointments", {
      token: patientToken, body: { slotId: auditSlot.data.data._id, symptoms: "Audit check" },
    });
    check("audit booking pending/unpaid", auditBooking.status === 201 && auditBooking.data.data.paymentStatus === "Unpaid");
    const unpaidConfirm = await req("PATCH", `/api/appointments/${auditBooking.data.data._id}/status`, {
      token: doctorToken, body: { status: "Confirmed" },
    });
    check("operator cannot confirm unpaid booking (400)", unpaidConfirm.status === 400);
    const pendingRx = await req("PATCH", `/api/appointments/${auditBooking.data.data._id}/prescription`, {
      token: doctorToken, body: { prescription: "Should not save" },
    });
    check("prescription on pending booking rejected (400)", pendingRx.status === 400);

    const auditPay = await req("POST", "/api/payments/init", {
      token: patientToken, body: { appointmentId: auditBooking.data.data._id },
    });
    const forged = await fetch(`${BASE}/api/payments/success?tran_id=${auditPay.data.transactionId}`, { redirect: "manual" });
    const historyAfterForge = await req("GET", "/api/payments/my", { token: patientToken });
    const forgedPayment = historyAfterForge.data.data.find((x) => x.transactionId === auditPay.data.transactionId);
    check("forged success callback does not mark demo payment Paid",
      [301, 302, 303, 307, 308].includes(forged.status) && forgedPayment && forgedPayment.status !== "Paid");

    const publicSlots = await req("GET", `/api/slots/doctor/${doctorId}`);
    const dhakaToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());
    check("public slots are never in the past",
      publicSlots.data.data.every((x) => x.date >= dhakaToday));

    const bearerWins = await fetch(`${BASE}/api/auth/me`, {
      headers: { Authorization: `Bearer ${patientToken}`, Cookie: `token=${adminToken}` },
    }).then((r) => r.json());
    check("Bearer token wins over stale cookie", bearerWins.user && bearerWins.user.role === "patient");

    const adminMe = await req("GET", "/api/auth/me", { token: adminToken });
    const selfDemote = await req("PATCH", `/api/admin/users/${adminMe.data.user._id}/role`, {
      token: adminToken, body: { role: "patient" },
    });
    check("admin cannot demote self (400)", selfDemote.status === 400);

    // --- Audit pass 2 regressions: adversarial inputs ---
    const objLogin = await req("POST", "/api/auth/login", {
      body: { email: "patient@caresync.com", password: { $gt: "" } },
    });
    check("object password rejected 400 (no 500)", objLogin.status === 400);

    const deptInject = await req("GET", "/api/doctors?department[$ne]=Cardiology");
    const allDoctors = await req("GET", "/api/doctors");
    check("department operator injection ignored", deptInject.data.total === allDoctors.data.total);

    const slotInject = await req("POST", "/api/appointments", {
      token: patientToken, body: { slotId: { $gt: "" } },
    });
    check("slotId operator injection rejected 400", slotInject.status === 400);

    const wishInject = await req("POST", "/api/wishlist", {
      token: patientToken, body: { doctorId: { $gt: "" } },
    });
    check("wishlist doctorId injection rejected 400", wishInject.status === 400);

    const payInject = await req("POST", "/api/payments/init", {
      token: patientToken, body: { appointmentId: { $gt: "" } },
    });
    check("payment appointmentId injection rejected 400", payInject.status === 400);

    const profileObj = await req("PATCH", "/api/users/me", {
      token: patientToken, body: { name: { x: 1 }, role: "admin" },
    });
    const meAfterObj = await req("GET", "/api/auth/me", { token: patientToken });
    check("profile object name rejected, role not escalated",
      profileObj.status === 400 && meAfterObj.data.user.role === "patient" &&
      typeof meAfterObj.data.user.name === "string");

    const todayDhaka = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());
    const pastTimeSlot = await req("POST", "/api/slots", {
      token: doctorToken,
      body: { date: todayDhaka, startTime: "00:01", endTime: "00:31", fee: 500, mode: "Online" },
    });
    check("today past-time slot rejected 400", pastTimeSlot.status === 400);

    const badDateSlot = await req("POST", "/api/slots", {
      token: doctorToken,
      body: { date: "2027-02-30", startTime: "09:00", endTime: "09:30", fee: 500 },
    });
    check("impossible calendar date rejected 400", badDateSlot.status === 400);

    const infFee = await req("POST", "/api/slots", {
      token: doctorToken,
      body: { date: dateOffset(20), startTime: "09:00", endTime: "09:30", fee: "Infinity" },
    });
    check("Infinity fee rejected 400", infFee.status === 400);

    const editBooked = await req("PATCH", `/api/slots/${auditSlot.data.data._id}`, {
      token: doctorToken, body: { fee: 1 },
    });
    check("editing a booked slot rejected 409", editBooked.status === 409);

    const parallelRegs = await Promise.all(
      Array.from({ length: 5 }, () =>
        req("POST", "/api/auth/register", {
          body: { name: "Race", email: "race-smoke@test.com", password: "Abcdef" },
        })
      )
    );
    check("parallel register same email: one 201, rest 409",
      parallelRegs.filter((r) => r.status === 201).length === 1 &&
      parallelRegs.filter((r) => r.status === 409).length === 4);

    const malformed = await fetch(`${BASE}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{bad",
    });
    const malformedBody = await malformed.json().catch(() => ({}));
    check("malformed JSON gets generic 400 (no parser leak)",
      malformed.status === 400 && malformedBody.message === "Invalid request data.");

    const hugePage = await req("GET", "/api/doctors?page=99999999999999999999");
    check("huge page clamped", hugePage.status === 200 && hugePage.data.page <= 10000);


  } finally {
    server.kill();
  }

  console.log(`\nSmoke test result: ${passed} passed, ${failed} failed`);
  if (failures.length) console.log(`Failures: ${failures.join("; ")}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
