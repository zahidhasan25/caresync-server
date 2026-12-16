// Appointments / booking.
// Challenge 2: slot collision & double-booking prevention - a booking is
// rejected when the same doctor/date/time already has a Confirmed appointment.
const express = require("express");
const { collection, newId } = require("../db");
const { verifyToken, requireRole } = require("../middleware/auth");
const { isPastSlot, timesOverlap, makeMutex } = require("../utils");
const bookingLock = makeMutex();

const router = express.Router();

async function confirmedCollision(doctorId, date, startTime, excludeAppointmentId = null, endTime = null) {
  const sameDay = await collection("appointments").find({ doctorId, date });
  return sameDay.find(
    (a) =>
      a._id !== excludeAppointmentId &&
      ["Confirmed", "In-Progress", "Completed"].includes(a.status) &&
      // Exact start match, or any time overlap when endTime is known.
      (a.startTime === startTime ||
        (endTime && timesOverlap(startTime, endTime, a.startTime, a.endTime || a.startTime)))
  );
}

// POST /api/appointments (patient) { slotId, symptoms? }
router.post("/", verifyToken, requireRole("patient"), (req, res, next) => bookingLock(() => bookAppointment(req, res, next)));
async function bookAppointment(req, res, next) {
  try {
    const { slotId, symptoms } = req.body || {};
    if (typeof slotId !== "string" || !slotId) {
      return res.status(400).json({ success: false, message: "slotId is required to book an appointment." });
    }
    const slot = await collection("slots").findOne({ _id: slotId });
    if (!slot) return res.status(404).json({ success: false, message: "Slot not found." });
    if (isPastSlot(slot.date, slot.startTime)) {
      return res.status(400).json({ success: false, message: "This slot time has already passed. Please choose an upcoming slot." });
    }

    const doctor = await collection("doctors").findOne({ _id: slot.doctorId });
    if (!doctor || doctor.status !== "approved") {
      return res.status(400).json({ success: false, message: "This doctor is not available for booking." });
    }

    // Challenge 2: reject if this doctor/date/time is already confirmed.
    const collision = await confirmedCollision(slot.doctorId, slot.date, slot.startTime, null, slot.endTime);
    if (collision) {
      return res.status(409).json({
        success: false,
        message: `This slot is already booked. ${slot.doctorName} has a confirmed appointment on ${slot.date} at ${slot.startTime}. Please choose a different slot.`,
      });
    }

    // Same patient cannot hold two active bookings for the same slot.
    const mine = await collection("appointments").find({ patientId: req.user._id, slotId });
    if (mine.some((a) => ["Pending", "Confirmed", "In-Progress"].includes(a.status))) {
      return res.status(409).json({ success: false, message: "You already have an active booking for this slot." });
    }

    const appointment = {
      _id: newId(),
      patientId: req.user._id,
      patientName: req.user.name,
      patientEmail: req.user.email,
      doctorId: slot.doctorId,
      doctorName: slot.doctorName,
      doctorRegNo: doctor.registrationNo || "",
      department: slot.department || doctor.department,
      slotId: slot._id,
      date: slot.date,
      startTime: slot.startTime,
      endTime: slot.endTime,
      mode: slot.mode,
      fee: slot.fee,
      status: "Pending",
      paymentStatus: "Unpaid",
      symptoms: String(symptoms || "").slice(0, 1000),
      prescription: "",
      notes: "",
      createdAt: new Date().toISOString(),
    };
    await collection("appointments").insertOne(appointment);
    res.status(201).json({
      success: true,
      message: "Appointment booked. Please complete payment to confirm your slot.",
      data: appointment,
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/appointments/my (patient)
router.get("/my", verifyToken, requireRole("patient"), async (req, res, next) => {
  try {
    const data = await collection("appointments").find(
      { patientId: req.user._id },
      { sort: { date: -1, startTime: -1 } }
    );
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/appointments/:id/cancel (patient, pending only)
router.patch("/:id/cancel", verifyToken, requireRole("patient"), async (req, res, next) => {
  try {
    const appointments = collection("appointments");
    const appointment = await appointments.findOne({ _id: req.params.id });
    if (!appointment) return res.status(404).json({ success: false, message: "Appointment not found." });
    if (appointment.patientId !== req.user._id) {
      return res.status(403).json({ success: false, message: "Forbidden: this is not your appointment." });
    }
    if (appointment.status !== "Pending") {
      return res.status(400).json({
        success: false,
        message: `Only pending appointments can be cancelled. This appointment is ${appointment.status}.`,
      });
    }
    await appointments.updateOne(
      { _id: appointment._id },
      { $set: { status: "Cancelled", updatedAt: new Date().toISOString() } }
    );
    await collection("payments").updateMany(
      { appointmentId: appointment._id, status: "Unpaid" },
      { $set: { status: "Cancelled", updatedAt: new Date().toISOString() } }
    );
    res.json({ success: true, message: "Appointment cancelled successfully." });
  } catch (err) {
    next(err);
  }
});

// GET /api/appointments/queue (operator: my patients queue)
router.get("/queue", verifyToken, requireRole("operator"), async (req, res, next) => {
  try {
    const doctor = await collection("doctors").findOne({ userId: req.user._id });
    if (!doctor) return res.status(404).json({ success: false, message: "No doctor profile found for this account." });
    const data = await collection("appointments").find(
      { doctorId: doctor._id },
      { sort: { date: 1, startTime: 1 } }
    );
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

const OPERATOR_TRANSITIONS = {
  Pending: ["Confirmed", "Cancelled"],
  Confirmed: ["In-Progress", "Cancelled"],
  "In-Progress": ["Completed"],
  Completed: [],
  Cancelled: [],
};

// PATCH /api/appointments/:id/status (operator) { status }
router.patch("/:id/status", verifyToken, requireRole("operator"), async (req, res, next) => {
  try {
    const { status } = req.body || {};
    const doctor = await collection("doctors").findOne({ userId: req.user._id });
    if (!doctor) return res.status(404).json({ success: false, message: "No doctor profile found for this account." });
    const appointments = collection("appointments");
    const appointment = await appointments.findOne({ _id: req.params.id });
    if (!appointment) return res.status(404).json({ success: false, message: "Appointment not found." });
    if (appointment.doctorId !== doctor._id) {
      return res.status(403).json({ success: false, message: "Forbidden: this appointment belongs to another doctor." });
    }
    const allowed = OPERATOR_TRANSITIONS[appointment.status] || [];
    if (!allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot move appointment from ${appointment.status} to ${status}. Allowed: ${allowed.join(", ") || "none"}.`,
      });
    }
    // A slot is confirmed by payment, not by the operator alone: confirming
    // an unpaid booking would create revenue that was never paid and block
    // the patient from cancelling.
    if (status === "Confirmed" && appointment.paymentStatus !== "Paid") {
      return res.status(400).json({
        success: false,
        message: "This appointment is not paid yet. It will be confirmed automatically once the patient completes payment.",
      });
    }
    // Confirming manually must also respect double-booking prevention.
    if (status === "Confirmed") {
      const collision = await confirmedCollision(
        appointment.doctorId, appointment.date, appointment.startTime, appointment._id, appointment.endTime
      );
      if (collision) {
        return res.status(409).json({
          success: false,
          message: "Another confirmed appointment already exists for this doctor, date and time.",
        });
      }
    }
    await appointments.updateOne(
      { _id: appointment._id },
      { $set: { status, updatedAt: new Date().toISOString() } }
    );
    if (status === "Cancelled" && appointment.slotId) {
      // Free the slot so another patient can book it.
      await collection("slots").updateOne(
        { _id: appointment.slotId },
        { $set: { status: "available", updatedAt: new Date().toISOString() } }
      );
    }
    res.json({ success: true, message: `Appointment marked as ${status}.`, data: { ...appointment, status } });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/appointments/:id/prescription (operator) { prescription, notes? }
router.patch("/:id/prescription", verifyToken, requireRole("operator"), async (req, res, next) => {
  try {
    const { prescription, notes } = req.body || {};
    if (!prescription) {
      return res.status(400).json({ success: false, message: "Prescription text is required." });
    }
    const doctor = await collection("doctors").findOne({ userId: req.user._id });
    if (!doctor) return res.status(404).json({ success: false, message: "No doctor profile found for this account." });
    const appointments = collection("appointments");
    const appointment = await appointments.findOne({ _id: req.params.id });
    if (!appointment) return res.status(404).json({ success: false, message: "Appointment not found." });
    if (appointment.doctorId !== doctor._id) {
      return res.status(403).json({ success: false, message: "Forbidden: this appointment belongs to another doctor." });
    }
    if (["Pending", "Cancelled"].includes(appointment.status)) {
      return res.status(400).json({
        success: false,
        message: `Prescriptions can only be written for confirmed consultations. This appointment is ${appointment.status}.`,
      });
    }
    const updates = {
      prescription: String(prescription).slice(0, 3000),
      notes: notes !== undefined ? String(notes).slice(0, 3000) : appointment.notes,
      updatedAt: new Date().toISOString(),
    };
    await appointments.updateOne({ _id: appointment._id }, { $set: updates });
    res.json({ success: true, message: "Prescription saved successfully.", data: { ...appointment, ...updates } });
  } catch (err) {
    next(err);
  }
});

// GET /api/appointments (admin: all appointments)
router.get("/", verifyToken, requireRole("admin"), async (req, res, next) => {
  try {
    const filter = {};
    if (["Pending", "Confirmed", "In-Progress", "Completed", "Cancelled"].includes(req.query.status)) {
      filter.status = req.query.status;
    }
    const data = await collection("appointments").find(filter, { sort: { date: -1, startTime: -1 } });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.confirmedCollision = confirmedCollision;
