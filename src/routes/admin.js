// Admin: doctor verification/approval, user management, transaction audit.
const express = require("express");
const { collection, newId } = require("../db");
const { publicUser } = require("../utils");
const { verifyToken, requireRole } = require("../middleware/auth");

const router = express.Router();
router.use(verifyToken, requireRole("admin"));

// GET /api/admin/doctors?status=pending|approved|rejected
router.get("/doctors", async (req, res, next) => {
  try {
    const filter = {};
    if (["pending", "approved", "rejected"].includes(req.query.status)) filter.status = req.query.status;
    const data = await collection("doctors").find(filter, { sort: { createdAt: -1 } });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/doctors/pending
router.get("/doctors/pending", async (req, res, next) => {
  try {
    const data = await collection("doctors").find({ status: "pending" }, { sort: { createdAt: -1 } });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

async function setDoctorStatus(req, res, next, status, message) {
  try {
    const doctors = collection("doctors");
    const doctor = await doctors.findOne({ _id: req.params.id });
    if (!doctor) return res.status(404).json({ success: false, message: "Doctor not found." });
    const updates = { status, updatedAt: new Date().toISOString() };
    if (status === "approved") updates.verified = true;
    if (status === "rejected") updates.verified = false;
    await doctors.updateOne({ _id: doctor._id }, { $set: updates });
    res.json({ success: true, message, data: { ...doctor, ...updates } });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/admin/doctors/:id/approve
router.patch("/doctors/:id/approve", (req, res, next) =>
  setDoctorStatus(req, res, next, "approved", "Doctor approved and verified successfully.")
);

// PATCH /api/admin/doctors/:id/reject
router.patch("/doctors/:id/reject", (req, res, next) =>
  setDoctorStatus(req, res, next, "rejected", "Doctor application rejected.")
);

// PATCH /api/admin/doctors/:id/verify { verified: true|false } (toggle when omitted)
router.patch("/doctors/:id/verify", async (req, res, next) => {
  try {
    const doctors = collection("doctors");
    const doctor = await doctors.findOne({ _id: req.params.id });
    if (!doctor) return res.status(404).json({ success: false, message: "Doctor not found." });
    const verified = typeof req.body?.verified === "boolean" ? req.body.verified : !doctor.verified;
    await doctors.updateOne({ _id: doctor._id }, { $set: { verified, updatedAt: new Date().toISOString() } });
    res.json({
      success: true,
      message: verified ? "Doctor marked as verified." : "Doctor verification removed.",
      data: { ...doctor, verified },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/users?role=patient|operator|admin
router.get("/users", async (req, res, next) => {
  try {
    const filter = {};
    if (["admin", "operator", "patient"].includes(req.query.role)) filter.role = req.query.role;
    const users = await collection("users").find(filter, { sort: { createdAt: -1 } });
    res.json({ success: true, data: users.map(publicUser) });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/users/:id/status { status: active|suspended }
router.patch("/users/:id/status", async (req, res, next) => {
  try {
    const { status } = req.body || {};
    if (!["active", "suspended"].includes(status)) {
      return res.status(400).json({ success: false, message: "Status must be active or suspended." });
    }
    const users = collection("users");
    const user = await users.findOne({ _id: req.params.id });
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    if (user.role === "admin") {
      return res.status(400).json({ success: false, message: "Admin accounts cannot be suspended." });
    }
    await users.updateOne({ _id: user._id }, { $set: { status, updatedAt: new Date().toISOString() } });
    res.json({
      success: true,
      message: status === "suspended" ? "User suspended successfully." : "User reactivated successfully.",
      data: publicUser({ ...user, status }),
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/users/:id/role { role: admin|operator|patient }
router.patch("/users/:id/role", async (req, res, next) => {
  try {
    const { role } = req.body || {};
    if (!["admin", "operator", "patient"].includes(role)) {
      return res.status(400).json({ success: false, message: "Role must be admin, operator or patient." });
    }
    const users = collection("users");
    const user = await users.findOne({ _id: req.params.id });
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    if (user._id === req.user._id && role !== user.role) {
      return res.status(400).json({ success: false, message: "You cannot change your own role." });
    }
    if (user.role === "admin" && role !== "admin") {
      return res.status(400).json({ success: false, message: "Admin accounts cannot be demoted." });
    }
    await users.updateOne({ _id: user._id }, { $set: { role, updatedAt: new Date().toISOString() } });

    // Promoting to operator creates a pending doctor profile if none exists.
    if (role === "operator") {
      const existing = await collection("doctors").findOne({ userId: user._id });
      if (!existing) {
        await collection("doctors").insertOne({
          _id: newId(), userId: user._id, name: user.name, email: user.email,
          department: "General Medicine", specialty: "General Physician",
          clinic: "CareSync Partner Clinic", location: "Dhaka", fee: 700,
          rating: 0, reviews: 0, experienceYears: 1, degree: "MBBS",
          image: user.image || "", bio: user.bio || "", verified: false, status: "pending",
          availableDays: ["Saturday", "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"],
          createdAt: new Date().toISOString(),
        });
      }
    }
    res.json({ success: true, message: `User role updated to ${role}.`, data: publicUser({ ...user, role }) });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/transactions (payment audit)
router.get("/transactions", async (req, res, next) => {
  try {
    const filter = {};
    if (["Paid", "Unpaid", "Failed", "Cancelled"].includes(req.query.status)) filter.status = req.query.status;
    const data = await collection("payments").find(filter, { sort: { createdAt: -1 } });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/tickets (support tickets from the contact page)
router.get("/tickets", async (req, res, next) => {
  try {
    const data = await collection("tickets").find({}, { sort: { createdAt: -1 } });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
