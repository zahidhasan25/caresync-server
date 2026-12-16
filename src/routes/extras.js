// Extras: wishlist / saved specialists, contact support tickets, profile update.
const express = require("express");
const { collection, newId } = require("../db");
const { publicUser, cleanString, isValidImageUrl, validFee, DEPARTMENTS, makeMutex } = require("../utils");
const wishlistLock = makeMutex();
const { verifyToken, requireRole, optionalAuth } = require("../middleware/auth");

const router = express.Router();

// --- Wishlist (patient) ---
// GET /api/wishlist
router.get("/wishlist", verifyToken, requireRole("patient"), async (req, res, next) => {
  try {
    const saved = await collection("wishlist").find({ patientId: req.user._id }, { sort: { createdAt: -1 } });
    const doctors = collection("doctors");
    const data = [];
    for (const item of saved) {
      const doctor = await doctors.findOne({ _id: item.doctorId });
      if (doctor && doctor.status === "approved") data.push({ ...item, doctor });
    }
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// POST /api/wishlist { doctorId }
router.post("/wishlist", verifyToken, requireRole("patient"), (req, res, next) => wishlistLock(() => addWishlist(req, res, next)));
async function addWishlist(req, res, next) {
  try {
    const { doctorId } = req.body || {};
    if (typeof doctorId !== "string" || !doctorId) return res.status(400).json({ success: false, message: "doctorId is required." });
    const doctor = await collection("doctors").findOne({ _id: doctorId });
    if (!doctor || doctor.status !== "approved") {
      return res.status(404).json({ success: false, message: "Doctor not found." });
    }
    const wishlist = collection("wishlist");
    const existing = await wishlist.findOne({ patientId: req.user._id, doctorId });
    if (existing) {
      return res.json({ success: true, message: "Specialist is already in your saved list.", data: existing });
    }
    const item = {
      _id: newId(), patientId: req.user._id, doctorId,
      createdAt: new Date().toISOString(),
    };
    try {
      await wishlist.insertOne(item);
    } catch (err) {
      if (err.code === 11000) {
        return res.json({ success: true, message: "Specialist is already in your saved list.", data: item });
      }
      throw err;
    }
    res.status(201).json({ success: true, message: "Specialist saved to your wishlist.", data: item });
  } catch (err) {
    next(err);
  }
}

// DELETE /api/wishlist/:doctorId
router.delete("/wishlist/:doctorId", verifyToken, requireRole("patient"), async (req, res, next) => {
  try {
    const wishlist = collection("wishlist");
    const existing = await wishlist.findOne({ patientId: req.user._id, doctorId: req.params.doctorId });
    if (!existing) return res.status(404).json({ success: false, message: "Saved specialist not found." });
    await wishlist.deleteOne({ _id: existing._id });
    res.json({ success: true, message: "Removed from your saved specialists." });
  } catch (err) {
    next(err);
  }
});

// --- Contact / support ticket ---
// POST /api/contact { name, email, subject, message }
router.post("/contact", optionalAuth, async (req, res, next) => {
  try {
    const name = cleanString(req.body?.name, 100);
    const email = cleanString(req.body?.email, 200).toLowerCase();
    const subject = cleanString(req.body?.subject, 200);
    const message = cleanString(req.body?.message, 3000);
    if (!name || !email || !subject || !message) {
      return res.status(400).json({
        success: false,
        message: "Name, email, subject and message are all required.",
      });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: "Please provide a valid email address." });
    }
    const ticket = {
      _id: newId(),
      name, email, subject, message,
      userId: req.user ? req.user._id : null,
      status: "open",
      createdAt: new Date().toISOString(),
    };
    await collection("tickets").insertOne(ticket);
    res.status(201).json({
      success: true,
      message: "Support ticket submitted. Our team will reply by email soon.",
      data: { ticketId: ticket._id, status: ticket.status },
    });
  } catch (err) {
    next(err);
  }
});

// --- Profile ---
// GET /api/users/me (includes the operator's own doctor profile, even
// while pending approval - the public doctors list only shows approved)
router.get("/users/me", verifyToken, async (req, res, next) => {
  try {
    let doctor = null;
    if (req.user.role === "operator") {
      doctor = await collection("doctors").findOne({ userId: req.user._id });
    }
    res.json({ success: true, user: req.user, doctor });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/users/me { name?, phone?, bio?, image?, ...doctor fields for operators }
router.patch("/users/me", verifyToken, async (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.name !== undefined && !cleanString(body.name, 100)) {
      return res.status(400).json({ success: false, message: "Name cannot be empty." });
    }
    if (body.image !== undefined && !isValidImageUrl(cleanString(body.image, 1000))) {
      return res.status(400).json({ success: false, message: "Profile image must be a valid http(s) URL." });
    }
    // Whitelist + string-only: role/status/email in the body are ignored,
    // and objects can never be stored into profile fields.
    const updates = { updatedAt: new Date().toISOString() };
    const caps = { name: 100, phone: 30, bio: 1000, image: 1000 };
    for (const field of ["name", "phone", "bio", "image"]) {
      if (body[field] !== undefined) updates[field] = cleanString(body[field], caps[field]);
    }
    const users = collection("users");
    await users.updateOne({ _id: req.user._id }, { $set: updates });
    const updatedUser = await users.findOne({ _id: req.user._id });

    // Operators can also update their public doctor profile fields.
    let doctor = null;
    if (req.user.role === "operator") {
      const doctors = collection("doctors");
      doctor = await doctors.findOne({ userId: req.user._id });
      if (doctor) {
        const doctorUpdates = { updatedAt: updates.updatedAt };
        for (const field of ["specialty", "clinic", "location", "degree", "bio", "image", "name", "registrationNo"]) {
          // Never blank out an existing doctor profile field with "".
          const value = cleanString(body[field], field === "bio" ? 1000 : 160);
          if (body[field] !== undefined && value !== "") doctorUpdates[field] = value;
        }
        if (DEPARTMENTS.includes(body.department)) doctorUpdates.department = body.department;
        if (body.fee !== undefined && validFee(body.fee) !== null) doctorUpdates.fee = validFee(body.fee);
        if (body.experienceYears !== undefined && Number.isFinite(Number(body.experienceYears))) {
          doctorUpdates.experienceYears = Math.min(70, Math.max(0, Math.floor(Number(body.experienceYears))));
        }
        await doctors.updateOne({ _id: doctor._id }, { $set: doctorUpdates });
        doctor = { ...doctor, ...doctorUpdates };
      }
    }
    res.json({
      success: true,
      message: "Profile updated successfully.",
      user: publicUser(updatedUser),
      doctor,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
