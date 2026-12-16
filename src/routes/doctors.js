// Doctors + departments.
// Challenge 4: compound multi-field filtering (department, min/max fee,
// location, search), sorting and server-side pagination with skip/limit.
const express = require("express");
const { collection } = require("../db");
const { escapeRegex } = require("../utils");
const { optionalAuth } = require("../middleware/auth");

const router = express.Router();

const SORTS = {
  "fee-asc": { fee: 1 },
  "fee-desc": { fee: -1 },
  rating: { rating: -1 },
  experience: { experienceYears: -1 },
  reviews: { reviews: -1 },
};

// GET /api/doctors?search=&department=&location=&minFee=&maxFee=&sort=rating&page=1&limit=9
router.get("/", async (req, res, next) => {
  try {
    // Query values must be plain strings: ?department[$ne]=x would
    // otherwise become a Mongo operator object (NoSQL injection).
    const str = (v) => (typeof v === "string" ? v.slice(0, 120) : "");
    const search = str(req.query.search);
    const department = str(req.query.department);
    const location = str(req.query.location);
    const { minFee, maxFee, sort } = req.query;
    const page = Math.min(10000, Math.max(1, parseInt(req.query.page, 10) || 1));
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 9));

    // Only admin-approved doctors are public.
    const filter = { status: "approved" };
    if (department) filter.department = department;
    if (location) filter.location = { $regex: escapeRegex(location), $options: "i" };
    if (minFee !== undefined || maxFee !== undefined) {
      filter.fee = {};
      if (minFee !== undefined && minFee !== "" && Number.isFinite(Number(minFee))) filter.fee.$gte = Number(minFee);
      if (maxFee !== undefined && maxFee !== "" && Number.isFinite(Number(maxFee))) filter.fee.$lte = Number(maxFee);
      if (!Object.keys(filter.fee).length) delete filter.fee;
    }
    if (search) {
      const rx = { $regex: escapeRegex(search), $options: "i" };
      filter.$or = [
        { name: rx }, { specialty: rx }, { department: rx },
        { clinic: rx }, { location: rx },
      ];
    }

    const doctors = collection("doctors");
    const total = await doctors.countDocuments(filter);
    const data = await doctors.find(filter, {
      sort: SORTS[sort] || { rating: -1 },
      skip: (page - 1) * limit,
      limit,
    });
    res.json({
      success: true,
      data,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/doctors/featured - top-rated verified specialists for the home page
router.get("/featured", async (req, res, next) => {
  try {
    const limit = Math.min(12, Math.max(1, parseInt(req.query.limit, 10) || 6));
    const data = await collection("doctors").find(
      { status: "approved", verified: true },
      { sort: { rating: -1, reviews: -1 }, limit }
    );
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// GET /api/doctors/:id
router.get("/:id", optionalAuth, async (req, res, next) => {
  try {
    const doctor = await collection("doctors").findOne({ _id: req.params.id });
    if (!doctor) {
      return res.status(404).json({ success: false, message: "Doctor not found." });
    }
    const isOwner = req.user && doctor.userId === req.user._id;
    const isAdmin = req.user && req.user.role === "admin";
    if (doctor.status !== "approved" && !isOwner && !isAdmin) {
      return res.status(404).json({ success: false, message: "Doctor not found." });
    }
    res.json({ success: true, data: doctor });
  } catch (err) {
    next(err);
  }
});

// GET /api/departments - with live doctor counts
async function listDepartments(req, res, next) {
  try {
    const departments = await collection("departments").find({}, { sort: { name: 1 } });
    const doctors = collection("doctors");
    const data = [];
    for (const dept of departments) {
      const doctorCount = await doctors.countDocuments({ department: dept.name, status: "approved" });
      data.push({ ...dept, doctorCount });
    }
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

module.exports = { doctorsRouter: router, listDepartments };
