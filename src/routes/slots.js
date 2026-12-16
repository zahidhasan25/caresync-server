// Consultation slots. Operators manage only their own slots; doctorId,
// doctorName and clinic are injected from the session's doctor profile,
// never trusted from the request body.
const express = require("express");
const { collection, newId } = require("../db");
const { timesOverlap, timeToMinutes, isValidDateString, isPastDate, isPastSlot, todayDhaka, validFee, makeMutex } = require("../utils");
const slotLock = makeMutex();
const { verifyToken, requireRole } = require("../middleware/auth");

const router = express.Router();

async function myDoctorProfile(req, res) {
  const doctor = await collection("doctors").findOne({ userId: req.user._id });
  if (!doctor) {
    res.status(404).json({ success: false, message: "No doctor profile found for this account." });
    return null;
  }
  return doctor;
}

async function findOverlap(doctorId, date, startTime, endTime, excludeSlotId = null) {
  const sameDay = await collection("slots").find({ doctorId, date });
  return sameDay.find(
    (s) => s._id !== excludeSlotId && timesOverlap(startTime, endTime, s.startTime, s.endTime)
  );
}

function validateSlotInput(body) {
  const { date, startTime, endTime, fee, mode } = body || {};
  if (!isValidDateString(date)) return "A valid date (YYYY-MM-DD) is required.";
  if (isPastDate(date)) return "Slot date cannot be in the past.";
  if (isPastSlot(date, startTime)) return "Slot start time has already passed today. Please pick a later time.";
  if (timeToMinutes(startTime) === null || timeToMinutes(endTime) === null) {
    return "Valid startTime and endTime (HH:MM) are required.";
  }
  if (timeToMinutes(endTime) <= timeToMinutes(startTime)) {
    return "End time must be after start time.";
  }
  if (fee !== undefined && validFee(fee) === null) {
    return "Fee must be a positive amount in BDT (maximum 100000).";
  }
  if (mode && !["In-Person", "Online"].includes(mode)) {
    return "Mode must be In-Person or Online.";
  }
  return null;
}

// GET /api/slots/doctor/:doctorId?date=YYYY-MM-DD (public)
router.get("/doctor/:doctorId", async (req, res, next) => {
  try {
    // Public listing never shows past slots (examiner must see bookable ones).
    const filter = { doctorId: req.params.doctorId, date: { $gte: todayDhaka() } };
    if (req.query.date) {
      if (!isValidDateString(req.query.date) || isPastDate(req.query.date)) {
        return res.json({ success: true, data: [] });
      }
      filter.date = req.query.date;
    }
    const all = await collection("slots").find(filter, { sort: { date: 1, startTime: 1 } });
    const data = all.filter((slot) => !isPastSlot(slot.date, slot.startTime));
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// GET /api/slots/my (operator)
router.get("/my", verifyToken, requireRole("operator"), async (req, res, next) => {
  try {
    const doctor = await myDoctorProfile(req, res);
    if (!doctor) return;
    const data = await collection("slots").find(
      { doctorId: doctor._id },
      { sort: { date: 1, startTime: 1 } }
    );
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// POST /api/slots (operator) { date, startTime, endTime, fee, mode }
router.post("/", verifyToken, requireRole("operator"), (req, res, next) => slotLock(() => createSlot(req, res, next)));
async function createSlot(req, res, next) {
  try {
    const doctor = await myDoctorProfile(req, res);
    if (!doctor) return;
    if (doctor.status !== "approved") {
      return res.status(403).json({
        success: false,
        message: "Your doctor profile is pending admin approval. You can create slots after approval.",
      });
    }
    const error = validateSlotInput(req.body);
    if (error) return res.status(400).json({ success: false, message: error });

    const { date, startTime, endTime } = req.body;
    const overlap = await findOverlap(doctor._id, date, startTime, endTime);
    if (overlap) {
      return res.status(409).json({
        success: false,
        message: `You already have a slot on ${date} from ${overlap.startTime} to ${overlap.endTime}. Overlapping slots are not allowed.`,
      });
    }

    const slot = {
      _id: newId(),
      // Auto-injected from the active session, never from the body:
      doctorId: doctor._id,
      userId: req.user._id,
      doctorName: doctor.name,
      clinic: doctor.clinic,
      department: doctor.department,
      date,
      startTime,
      endTime,
      fee: req.body.fee !== undefined ? validFee(req.body.fee) : doctor.fee,
      mode: req.body.mode || "In-Person",
      status: "available",
      createdAt: new Date().toISOString(),
    };
    try {
      await collection("slots").insertOne(slot);
    } catch (err) {
      if (err.code === 11000) {
        return res.status(409).json({ success: false, message: "You already have a slot at this date and start time." });
      }
      throw err;
    }
    res.status(201).json({ success: true, message: "Slot created successfully.", data: slot });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/slots/:id (operator, own slot only)
router.patch("/:id", verifyToken, requireRole("operator"), (req, res, next) => slotLock(() => patchSlot(req, res, next)));
async function patchSlot(req, res, next) {
  try {
    const doctor = await myDoctorProfile(req, res);
    if (!doctor) return;
    const slots = collection("slots");
    const slot = await slots.findOne({ _id: req.params.id });
    if (!slot) return res.status(404).json({ success: false, message: "Slot not found." });
    if (slot.doctorId !== doctor._id) {
      return res.status(403).json({ success: false, message: "Forbidden: you can only edit your own slots." });
    }
    const activeBooking = await collection("appointments").findOne({
      slotId: slot._id,
      status: { $in: ["Pending", "Confirmed", "In-Progress"] },
    });
    if (activeBooking) {
      return res.status(409).json({
        success: false,
        message: "This slot already has an appointment and cannot be edited. Cancel the appointment first or create a new slot.",
      });
    }
    const merged = { ...slot, ...req.body };
    const error = validateSlotInput(merged);
    if (error) return res.status(400).json({ success: false, message: error });
    const overlap = await findOverlap(doctor._id, merged.date, merged.startTime, merged.endTime, slot._id);
    if (overlap) {
      return res.status(409).json({
        success: false,
        message: `This overlaps your existing slot on ${merged.date} from ${overlap.startTime} to ${overlap.endTime}.`,
      });
    }
    const updates = {
      date: merged.date,
      startTime: merged.startTime,
      endTime: merged.endTime,
      fee: validFee(merged.fee),
      mode: merged.mode,
    };
    await slots.updateOne({ _id: slot._id }, { $set: updates });
    res.json({ success: true, message: "Slot updated successfully.", data: { ...slot, ...updates } });
  } catch (err) {
    next(err);
  }
}

// DELETE /api/slots/:id (operator, own slot only)
router.delete("/:id", verifyToken, requireRole("operator"), async (req, res, next) => {
  try {
    const doctor = await myDoctorProfile(req, res);
    if (!doctor) return;
    const slots = collection("slots");
    const slot = await slots.findOne({ _id: req.params.id });
    if (!slot) return res.status(404).json({ success: false, message: "Slot not found." });
    if (slot.doctorId !== doctor._id) {
      return res.status(403).json({ success: false, message: "Forbidden: you can only delete your own slots." });
    }
    const booked = await collection("appointments").findOne({
      slotId: slot._id,
      status: { $in: ["Pending", "Confirmed", "In-Progress", "Completed"] },
    });
    if (booked) {
      return res.status(409).json({
        success: false,
        message: "This slot has an appointment and cannot be deleted.",
      });
    }
    await slots.deleteOne({ _id: slot._id });
    res.json({ success: true, message: "Slot deleted successfully." });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
