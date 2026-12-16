// Analytics.
// Challenge 1: GET /api/analytics/operator uses a MongoDB aggregation
// pipeline ($match / $group / $project) for total revenue, monthly
// appointment volume and average rating. In in-memory mode the same
// numbers are computed in JS so local demo behaviour matches.
const express = require("express");
const { collection, isMongo, dbMode } = require("../db");
const { verifyToken, requireRole } = require("../middleware/auth");

const router = express.Router();
const REVENUE_STATUSES = ["Confirmed", "In-Progress", "Completed"];

// GET /api/analytics/operator (operator)
router.get("/operator", verifyToken, requireRole("operator"), async (req, res, next) => {
  try {
    const doctor = await collection("doctors").findOne({ userId: req.user._id });
    if (!doctor) return res.status(404).json({ success: false, message: "No doctor profile found for this account." });

    let monthly;
    let totals;
    if (isMongo()) {
      // Challenge 1 aggregation pipeline.
      monthly = await collection("appointments").aggregate([
        { $match: { doctorId: doctor._id, status: { $in: REVENUE_STATUSES }, paymentStatus: "Paid" } },
        {
          $group: {
            _id: { $substr: ["$date", 0, 7] }, // YYYY-MM
            appointments: { $sum: 1 },
            revenue: { $sum: "$fee" },
          },
        },
        { $project: { _id: 0, month: "$_id", appointments: 1, revenue: 1 } },
        { $sort: { month: 1 } },
      ]);
      const [agg] = await collection("appointments").aggregate([
        { $match: { doctorId: doctor._id, status: { $in: REVENUE_STATUSES }, paymentStatus: "Paid" } },
        {
          $group: {
            _id: "$doctorId",
            totalAppointments: { $sum: 1 },
            totalRevenue: { $sum: "$fee" },
            averageFee: { $avg: "$fee" },
          },
        },
        { $project: { _id: 0, totalAppointments: 1, totalRevenue: 1, averageFee: 1 } },
      ]);
      totals = agg || { totalAppointments: 0, totalRevenue: 0, averageFee: 0 };
    } else {
      const mine = (await collection("appointments").find({ doctorId: doctor._id }))
        .filter((a) => REVENUE_STATUSES.includes(a.status) && a.paymentStatus === "Paid");
      const byMonth = {};
      for (const a of mine) {
        const month = String(a.date).slice(0, 7);
        byMonth[month] = byMonth[month] || { month, appointments: 0, revenue: 0 };
        byMonth[month].appointments += 1;
        byMonth[month].revenue += a.fee;
      }
      monthly = Object.values(byMonth).sort((x, y) => x.month.localeCompare(y.month));
      totals = {
        totalAppointments: mine.length,
        totalRevenue: mine.reduce((sum, a) => sum + a.fee, 0),
        averageFee: mine.length ? mine.reduce((sum, a) => sum + a.fee, 0) / mine.length : 0,
      };
    }

    const allMine = await collection("appointments").find({ doctorId: doctor._id });
    res.json({
      success: true,
      data: {
        doctorId: doctor._id,
        doctorName: doctor.name,
        department: doctor.department,
        totalRevenue: totals.totalRevenue,
        totalAppointments: totals.totalAppointments,
        averageFee: Math.round(totals.averageFee || 0),
        averageRating: doctor.rating,
        totalReviews: doctor.reviews,
        pendingAppointments: allMine.filter((a) => a.status === "Pending").length,
        completedAppointments: allMine.filter((a) => a.status === "Completed").length,
        monthly,
        dbMode: dbMode(),
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/analytics/admin (admin global overview)
router.get("/admin", verifyToken, requireRole("admin"), async (req, res, next) => {
  try {
    let topSpecialties;
    let revenueAgg;
    if (isMongo()) {
      topSpecialties = await collection("appointments").aggregate([
        { $match: { status: { $in: REVENUE_STATUSES }, paymentStatus: "Paid" } },
        { $group: { _id: "$department", appointments: { $sum: 1 }, revenue: { $sum: "$fee" } } },
        { $project: { _id: 0, department: "$_id", appointments: 1, revenue: 1 } },
        { $sort: { appointments: -1 } },
        { $limit: 6 },
      ]);
      // Revenue from paid, non-cancelled appointments (same basis as
      // topSpecialties) so a paid-then-cancelled booking is not counted.
      const [agg] = await collection("appointments").aggregate([
        { $match: { status: { $in: REVENUE_STATUSES }, paymentStatus: "Paid" } },
        { $group: { _id: null, totalRevenue: { $sum: "$fee" }, paidTransactions: { $sum: 1 } } },
        { $project: { _id: 0, totalRevenue: 1, paidTransactions: 1 } },
      ]);
      revenueAgg = agg || { totalRevenue: 0, paidTransactions: 0 };
    } else {
      const appointments = (await collection("appointments").find({}))
        .filter((a) => REVENUE_STATUSES.includes(a.status) && a.paymentStatus === "Paid");
      const byDept = {};
      for (const a of appointments) {
        byDept[a.department] = byDept[a.department] || { department: a.department, appointments: 0, revenue: 0 };
        byDept[a.department].appointments += 1;
        byDept[a.department].revenue += a.fee;
      }
      topSpecialties = Object.values(byDept).sort((x, y) => y.appointments - x.appointments).slice(0, 6);
      revenueAgg = {
        totalRevenue: appointments.reduce((sum, a) => sum + a.fee, 0),
        paidTransactions: appointments.length,
      };
    }

    const [totalUsers, totalDoctors, pendingDoctors, activeAppointments, totalAppointments] =
      await Promise.all([
        collection("users").countDocuments(),
        collection("doctors").countDocuments({ status: "approved" }),
        collection("doctors").countDocuments({ status: "pending" }),
        collection("appointments").countDocuments({ status: { $in: ["Pending", "Confirmed", "In-Progress"] } }),
        collection("appointments").countDocuments(),
      ]);

    res.json({
      success: true,
      data: {
        totalRevenue: revenueAgg.totalRevenue,
        paidTransactions: revenueAgg.paidTransactions,
        totalUsers,
        totalDoctors,
        pendingDoctors,
        activeAppointments,
        totalAppointments,
        topSpecialties,
        dbMode: dbMode(),
      },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
