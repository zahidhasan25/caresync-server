// Seed data: admin + demo accounts, departments, 12 doctors, upcoming slots,
// and past completed appointments/payments so analytics show real numbers.
// Runs only when the users collection is empty.
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { collection, newId } = require("./db");
const { dateOffset } = require("./utils");

// Deterministic seed IDs: if two serverless instances seed at the same
// time, the second insert hits duplicate-key on _id instead of creating
// a second copy of every doctor/department.
function seedId(kind, key) {
  return crypto.createHash("md5").update(`caresync-seed-${kind}-${key}`).digest("hex").slice(0, 24);
}
function isFriday(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay() === 5;
}

const DEPARTMENTS = [
  { name: "Cardiology", slug: "cardiology", icon: "heart-pulse", description: "Heart and cardiovascular care, ECG, echocardiogram and hypertension management." },
  { name: "Neurology", slug: "neurology", icon: "brain", description: "Brain, spine and nervous system disorders, migraine and stroke follow-up." },
  { name: "Pediatrics", slug: "pediatrics", icon: "baby", description: "Child health, vaccination, growth monitoring and newborn care." },
  { name: "Dermatology", slug: "dermatology", icon: "sparkles", description: "Skin, hair and nail treatment, allergy and cosmetic dermatology." },
  { name: "Orthopedics", slug: "orthopedics", icon: "bone", description: "Bone, joint and sports injury care, fracture and arthritis treatment." },
  { name: "General Medicine", slug: "general-medicine", icon: "stethoscope", description: "Everyday illness, fever, diabetes, thyroid and full-body checkups." },
];

// fee is in BDT. status "pending" doctors wait for admin approval (demo for admin panel).
const DOCTORS = [
  { name: "Dr. Ariful Islam", department: "Cardiology", specialty: "Interventional Cardiologist", clinic: "CareSync Heart Centre, Dhanmondi", location: "Dhaka", fee: 1200, rating: 4.9, reviews: 342, experienceYears: 14, degree: "MBBS, MD (Cardiology), FCPS", verified: true, status: "approved", image: "https://i.pravatar.cc/300?img=12", bio: "Specialist in angioplasty, heart failure and preventive cardiology with 14 years of experience in Dhaka's leading cardiac hospitals." },
  { name: "Dr. Farhana Rahman", department: "Cardiology", specialty: "Clinical Cardiologist", clinic: "Square Hospital, Panthapath", location: "Dhaka", fee: 1000, rating: 4.8, reviews: 268, experienceYears: 11, degree: "MBBS, D-Card, MD (Cardiology)", verified: true, status: "approved", image: "https://i.pravatar.cc/300?img=47", bio: "Focuses on hypertension, echocardiography and women's heart health." },
  { name: "Dr. Tanvir Ahmed", department: "Neurology", specialty: "Neurologist & Stroke Specialist", clinic: "National Institute of Neurosciences, Agargaon", location: "Dhaka", fee: 1100, rating: 4.9, reviews: 291, experienceYears: 13, degree: "MBBS, MD (Neurology), FCPS", verified: true, status: "approved", image: "https://i.pravatar.cc/300?img=13", bio: "Treats stroke, epilepsy, Parkinson's disease and chronic migraine." },
  { name: "Dr. Sharmin Akter", department: "Neurology", specialty: "Consultant Neurologist", clinic: "Chattogram Medical College Hospital", location: "Chattogram", fee: 900, rating: 4.7, reviews: 184, experienceYears: 9, degree: "MBBS, MD (Neurology)", verified: true, status: "approved", image: "https://i.pravatar.cc/300?img=44", bio: "Special interest in headache disorders, neuropathy and sleep problems." },
  { name: "Dr. Mahmudul Hasan", department: "Pediatrics", specialty: "Child Specialist", clinic: "Dhaka Shishu Hospital, Shyamoli", location: "Dhaka", fee: 800, rating: 4.9, reviews: 421, experienceYears: 12, degree: "MBBS, DCH, FCPS (Paediatrics)", verified: true, status: "approved", image: "https://i.pravatar.cc/300?img=59", bio: "Newborn care, vaccination planning and childhood asthma management." },
  { name: "Dr. Nusrat Jahan", department: "Pediatrics", specialty: "Paediatric Consultant", clinic: "Rajshahi Medical College Hospital", location: "Rajshahi", fee: 700, rating: 4.8, reviews: 203, experienceYears: 8, degree: "MBBS, MD (Paediatrics)", verified: true, status: "approved", image: "https://i.pravatar.cc/300?img=45", bio: "Growth and nutrition counselling, fever and infection care for children." },
  { name: "Dr. Kamrul Chowdhury", department: "Dermatology", specialty: "Dermatologist & Laser Specialist", clinic: "CareSync Skin Clinic, Gulshan", location: "Dhaka", fee: 1000, rating: 4.8, reviews: 256, experienceYears: 10, degree: "MBBS, DDV, FCPS (Dermatology)", verified: true, status: "approved", image: "https://i.pravatar.cc/300?img=15", bio: "Acne, eczema, hair loss and laser treatment for pigmentation." },
  { name: "Dr. Sadia Afrin", department: "Dermatology", specialty: "Skin & Allergy Specialist", clinic: "Khulna Medical College Hospital", location: "Khulna", fee: 750, rating: 4.6, reviews: 139, experienceYears: 7, degree: "MBBS, DDV", verified: false, status: "approved", image: "https://i.pravatar.cc/300?img=49", bio: "Allergic skin disease, fungal infection and cosmetic dermatology." },
  { name: "Dr. Rezaul Karim", department: "Orthopedics", specialty: "Orthopaedic & Trauma Surgeon", clinic: "National Institute of Traumatology, Sher-e-Bangla Nagar", location: "Dhaka", fee: 1100, rating: 4.8, reviews: 237, experienceYears: 15, degree: "MBBS, MS (Orthopaedics)", verified: true, status: "approved", image: "https://i.pravatar.cc/300?img=51", bio: "Fracture care, knee replacement and sports injury rehabilitation." },
  { name: "Dr. Imran Hossain", department: "Orthopedics", specialty: "Joint & Spine Specialist", clinic: "Sylhet MAG Osmani Medical College Hospital", location: "Sylhet", fee: 850, rating: 4.7, reviews: 162, experienceYears: 9, degree: "MBBS, D-Ortho, MS (Orthopaedics)", verified: true, status: "approved", image: "https://i.pravatar.cc/300?img=53", bio: "Back pain, arthritis and arthroscopic knee surgery." },
  { name: "Dr. Anika Tabassum", department: "General Medicine", specialty: "Internal Medicine Specialist", clinic: "CareSync Family Clinic, Uttara", location: "Dhaka", fee: 600, rating: 4.9, reviews: 388, experienceYears: 10, degree: "MBBS, FCPS (Medicine)", verified: true, status: "approved", image: "https://i.pravatar.cc/300?img=26", bio: "Diabetes, thyroid, hypertension and annual health screening." },
  { name: "Dr. Rashedul Alam", department: "General Medicine", specialty: "General Physician", clinic: "Barishal Sher-e-Bangla Medical College Hospital", location: "Barishal", fee: 500, rating: 4.5, reviews: 98, experienceYears: 6, degree: "MBBS, CCD (Diabetes)", verified: false, status: "pending", image: "https://i.pravatar.cc/300?img=68", bio: "Fever, gastric problems, diabetes follow-up and telemedicine consultations. Application awaiting admin verification." },
];

const SLOT_TIMES = [
  ["10:00", "10:30"], ["11:00", "11:30"], ["12:00", "12:30"],
  ["16:00", "16:30"], ["17:00", "17:30"], ["19:00", "19:30"],
];

// Slot-expiry guard: seeded slots only cover 7 days. If the examiner opens
// the site later, every slot would be in the past and booking would break.
// On every start, top up missing slots for the next 7 days (idempotent:
// existing doctor/date/startTime combos are skipped, unique index backs it).
async function topUpSlots() {
  const doctors = await collection("doctors").find({ status: "approved" });
  if (!doctors.length) return 0;
  const existing = await collection("slots").find({ date: { $gte: dateOffset(0) } });
  const have = new Set(existing.map((s) => `${s.doctorId}|${s.date}|${s.startTime}`));
  const now = new Date().toISOString();
  const missing = [];
  for (const doctor of doctors) {
    for (let day = 1; day <= 7; day++) {
      const date = dateOffset(day);
      if (isFriday(date)) continue; // chamber closed on Friday
      const picks = [SLOT_TIMES[(day + doctor.name.length) % SLOT_TIMES.length], SLOT_TIMES[(day + 3) % SLOT_TIMES.length]];
      for (const [startTime, endTime] of picks) {
        if (have.has(`${doctor._id}|${date}|${startTime}`)) continue;
        missing.push({
          _id: seedId("slot", `${doctor._id}|${date}|${startTime}`),
          doctorId: doctor._id, userId: doctor.userId || null,
          doctorName: doctor.name, clinic: doctor.clinic, department: doctor.department,
          date, startTime, endTime, fee: doctor.fee,
          mode: startTime >= "16:00" ? "Online" : "In-Person",
          status: "available", createdAt: now,
        });
      }
    }
  }
  if (missing.length) {
    await collection("slots").insertMany(missing);
    console.log(`[seed] Topped up ${missing.length} upcoming slots (next 7 days)`);
  }
  return missing.length;
}

async function seed() {
  const users = collection("users");
  const existing = await users.countDocuments();
  const existingDoctors = await collection("doctors").countDocuments();
  if (existing > 0 && existingDoctors > 0) {
    // Backfill registration numbers on databases seeded before the field
    // existed (admin license review + PDF invoice use it).
    const doctors = await collection("doctors").find({});
    let i = 0;
    for (const doctor of doctors) {
      i += 1;
      if (!doctor.registrationNo) {
        await collection("doctors").updateOne(
          { _id: doctor._id },
          { $set: { registrationNo: `BMDC-${42000 + i * 137}` } }
        );
      }
    }
    console.log("[seed] Data already exists, skipping seed");
    await topUpSlots();
    return;
  }
  if (existing > 0) {
    // Partial seed (crash/concurrent cold start): fall through and seed
    // the missing collections; deterministic IDs + unique indexes make
    // re-inserting the existing rows a no-op.
    console.log("[seed] Partial seed detected, completing missing collections");
  }
  const now = new Date().toISOString();
  const hash = (pw) => bcrypt.hashSync(pw, 10);

  // --- Accounts (credentials documented in README for the examiner) ---
  const admin = { _id: seedId("user", "admin@caresync.com"), name: "CareSync Admin", email: "admin@caresync.com", passwordHash: hash("Admin@1234"), role: "admin", image: "", phone: "+8801700000000", bio: "Platform administrator", status: "active", provider: "local", createdAt: now };
  const demoDoctorUser = { _id: seedId("user", "doctor@caresync.com"), name: "Dr. Ariful Islam", email: "doctor@caresync.com", passwordHash: hash("Doctor@123"), role: "operator", image: DOCTORS[0].image, phone: "+8801711000001", bio: DOCTORS[0].bio, status: "active", provider: "local", createdAt: now };
  const demoPatient = { _id: seedId("user", "patient@caresync.com"), name: "Rahim Uddin", email: "patient@caresync.com", passwordHash: hash("Patient@123"), role: "patient", image: "https://i.pravatar.cc/300?img=3", phone: "+8801811000002", bio: "Demo patient account", status: "active", provider: "local", createdAt: now };
  const extraPatients = [
    { name: "Fatema Begum", email: "fatema@example.com" },
    { name: "Jamal Hossain", email: "jamal@example.com" },
    { name: "Mitu Rani Das", email: "mitu@example.com" },
  ].map((p, i) => ({
    _id: seedId("user", p.email), name: p.name, email: p.email, passwordHash: hash("Patient@123"),
    role: "patient", image: `https://i.pravatar.cc/300?img=${20 + i}`, phone: "", bio: "",
    status: "active", provider: "local", createdAt: now,
  }));
  await users.insertMany([admin, demoDoctorUser, demoPatient, ...extraPatients]);

  await collection("departments").insertMany(
    DEPARTMENTS.map((d) => ({ _id: seedId("dept", d.slug), ...d, createdAt: now }))
  );

  // --- Doctor profiles (first one belongs to the demo operator account) ---
  const doctorDocs = DOCTORS.map((d, i) => ({
    _id: seedId("doctor", d.name),
    registrationNo: `BMDC-${42000 + (i + 1) * 137}`,
    userId: i === 0 ? demoDoctorUser._id : null,
    email: i === 0 ? demoDoctorUser.email : `doctor${i + 1}@caresync.example.com`,
    availableDays: ["Saturday", "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"],
    createdAt: now,
    ...d,
  }));
  await collection("doctors").insertMany(doctorDocs);
  const approvedDoctors = doctorDocs.filter((d) => d.status === "approved");

  // --- Upcoming consultation slots (next 7 days, relative to seed date) ---
  const slotTimes = SLOT_TIMES;
  const slots = [];
  for (const doctor of approvedDoctors) {
    for (let day = 1; day <= 7; day++) {
      if (isFriday(dateOffset(day))) continue; // chamber closed on Friday
      // Two slots per doctor per day, rotated so the calendar looks natural.
      const picks = [slotTimes[(day + doctor.name.length) % slotTimes.length], slotTimes[(day + 3) % slotTimes.length]];
      for (const [startTime, endTime] of picks) {
        slots.push({
          _id: seedId("slot", `${doctor._id}|${dateOffset(day)}|${startTime}`),
          doctorId: doctor._id, userId: doctor.userId,
          doctorName: doctor.name, clinic: doctor.clinic, department: doctor.department,
          date: dateOffset(day), startTime, endTime, fee: doctor.fee,
          mode: startTime >= "16:00" ? "Online" : "In-Person",
          status: "available", createdAt: now,
        });
      }
    }
  }
  await collection("slots").insertMany(slots);

  // --- Past completed appointments + payments (analytics demo data) ---
  const patients = [demoPatient, ...extraPatients];
  const appointments = [];
  const payments = [];
  let n = 0;
  for (const doctor of approvedDoctors.slice(0, 8)) {
    for (const daysAgo of [75, 45, 18, 6]) {
      const patient = patients[n % patients.length];
      const appointmentId = seedId("appt", `${doctor._id}|${daysAgo}`);
      const date = dateOffset(-daysAgo);
      appointments.push({
        _id: appointmentId, patientId: patient._id, patientName: patient.name, patientEmail: patient.email,
        doctorId: doctor._id, doctorName: doctor.name, doctorRegNo: doctor.registrationNo || "",
        department: doctor.department,
        slotId: null, date, startTime: "11:00", endTime: "11:30",
        mode: daysAgo % 2 ? "Online" : "In-Person", fee: doctor.fee,
        status: "Completed", paymentStatus: "Paid",
        symptoms: "Follow-up consultation", prescription: "Continue prescribed medicine for 14 days. Review after 2 weeks.",
        notes: "Patient responded well to treatment.", createdAt: new Date(Date.now() - daysAgo * 86400000).toISOString(),
      });
      payments.push({
        _id: seedId("pay", appointmentId), appointmentId, patientId: patient._id, doctorId: doctor._id,
        amount: doctor.fee, currency: "BDT",
        transactionId: `CS-SEED-${1000 + n}`, bookingRef: `BK-${1000 + n}`,
        status: "Paid", gateway: "demo",
        createdAt: new Date(Date.now() - daysAgo * 86400000).toISOString(),
        paidAt: new Date(Date.now() - daysAgo * 86400000).toISOString(),
      });
      n++;
    }
  }
  await collection("appointments").insertMany(appointments);
  await collection("payments").insertMany(payments);

  console.log(
    `[seed] Seeded admin, demo doctor/patient, ${doctorDocs.length} doctors, ${slots.length} slots, ${appointments.length} past appointments`
  );
}

module.exports = { seed, topUpSlots, DEPARTMENTS };
