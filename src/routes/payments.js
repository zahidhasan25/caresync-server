// Payment integration: SSLCommerz sandbox when store credentials are set,
// otherwise a clearly-labelled DEMO flow so booking -> payment -> confirmed
// is testable locally without keys. Demo payments never pretend to be real
// SSLCommerz responses (gateway field is "demo", response has demo: true).
const express = require("express");
const crypto = require("crypto");
const { collection, newId } = require("../db");
const { verifyToken, requireRole } = require("../middleware/auth");
const { confirmedCollision } = require("./appointments");

const router = express.Router();

function clientUrl() {
  return (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
}
function serverUrl(req) {
  return (process.env.SERVER_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
}
function sslConfigured() {
  return Boolean(process.env.SSLCOMMERZ_STORE_ID && process.env.SSLCOMMERZ_STORE_PASSWORD);
}
function sslBaseUrl() {
  return process.env.SSLCOMMERZ_IS_LIVE === "true"
    ? "https://securepay.sslcommerz.com"
    : "https://sandbox.sslcommerz.com";
}

// Mark a payment Paid and confirm its appointment, respecting double-booking.
async function markPaid(payment) {
  const appointments = collection("appointments");
  const appointment = await appointments.findOne({ _id: payment.appointmentId });
  if (!appointment) return { ok: false, message: "Appointment not found for this payment." };
  if (appointment.status === "Cancelled") {
    return { ok: false, message: "This appointment was cancelled and cannot be confirmed." };
  }
  const collision = await confirmedCollision(
    appointment.doctorId, appointment.date, appointment.startTime, appointment._id
  );
  if (collision) {
    return {
      ok: false,
      message: "This slot was already confirmed by another patient. Please contact support for a refund/reschedule.",
    };
  }
  const now = new Date().toISOString();
  await collection("payments").updateOne(
    { _id: payment._id },
    { $set: { status: "Paid", paidAt: now, updatedAt: now } }
  );
  await appointments.updateOne(
    { _id: appointment._id },
    { $set: { status: "Confirmed", paymentStatus: "Paid", updatedAt: now } }
  );
  if (appointment.slotId) {
    await collection("slots").updateOne({ _id: appointment.slotId }, { $set: { status: "booked" } });
  }
  return { ok: true, appointment: { ...appointment, status: "Confirmed", paymentStatus: "Paid" } };
}

async function markFailed(payment, status) {
  const now = new Date().toISOString();
  await collection("payments").updateOne(
    { _id: payment._id },
    { $set: { status, updatedAt: now } }
  );
  // Appointment stays Pending/Unpaid so the patient can retry payment.
}

// POST /api/payments/init (patient) { appointmentId }
router.post("/init", verifyToken, requireRole("patient"), async (req, res, next) => {
  try {
    const { appointmentId } = req.body || {};
    if (!appointmentId) {
      return res.status(400).json({ success: false, message: "appointmentId is required." });
    }
    const appointment = await collection("appointments").findOne({ _id: appointmentId });
    if (!appointment) return res.status(404).json({ success: false, message: "Appointment not found." });
    if (appointment.patientId !== req.user._id) {
      return res.status(403).json({ success: false, message: "Forbidden: this is not your appointment." });
    }
    if (appointment.paymentStatus === "Paid") {
      return res.status(400).json({ success: false, message: "This appointment is already paid." });
    }
    if (appointment.status === "Cancelled") {
      return res.status(400).json({ success: false, message: "Cancelled appointments cannot be paid." });
    }

    const transactionId = `CS-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const payment = {
      _id: newId(),
      appointmentId: appointment._id,
      patientId: req.user._id,
      doctorId: appointment.doctorId,
      amount: appointment.fee,
      currency: "BDT",
      transactionId,
      bookingRef: appointment._id,
      status: "Unpaid",
      gateway: sslConfigured() ? "sslcommerz" : "demo",
      createdAt: new Date().toISOString(),
      paidAt: null,
    };
    await collection("payments").insertOne(payment);

    if (!sslConfigured()) {
      // DEMO flow (no SSLCommerz keys configured).
      return res.json({
        success: true,
        demo: true,
        gateway: "demo",
        message:
          "SSLCommerz keys are not configured, so this is a DEMO payment. Call POST /api/payments/demo/confirm with the transactionId to simulate a successful payment.",
        transactionId,
        amount: payment.amount,
        currency: "BDT",
        confirmEndpoint: "/api/payments/demo/confirm",
      });
    }

    // Real SSLCommerz sandbox session creation.
    const form = new URLSearchParams({
      store_id: process.env.SSLCOMMERZ_STORE_ID,
      store_passwd: process.env.SSLCOMMERZ_STORE_PASSWORD,
      total_amount: String(payment.amount),
      currency: "BDT",
      tran_id: transactionId,
      success_url: `${serverUrl(req)}/api/payments/success`,
      fail_url: `${serverUrl(req)}/api/payments/fail`,
      cancel_url: `${serverUrl(req)}/api/payments/cancel`,
      ipn_url: `${serverUrl(req)}/api/payments/ipn`,
      shipping_method: "NO",
      product_name: `CareSync consultation with ${appointment.doctorName}`,
      product_category: "Healthcare",
      product_profile: "general",
      cus_name: req.user.name,
      cus_email: req.user.email,
      cus_add1: "Dhaka",
      cus_city: "Dhaka",
      cus_country: "Bangladesh",
      cus_phone: req.user.phone || "01700000000",
    });
    const sslRes = await fetch(`${sslBaseUrl()}/gwprocess/v4/api.php`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
    });
    const sslData = await sslRes.json().catch(() => ({}));
    if (!sslData.GatewayPageURL) {
      console.error("[sslcommerz] session failed:", sslData.failedreason || sslRes.status);
      await markFailed(payment, "Failed");
      return res.status(502).json({
        success: false,
        message: "Could not start SSLCommerz payment session. Please try again.",
      });
    }
    res.json({
      success: true,
      demo: false,
      gateway: "sslcommerz",
      transactionId,
      amount: payment.amount,
      currency: "BDT",
      paymentUrl: sslData.GatewayPageURL,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/payments/demo/confirm (patient) { transactionId }
// Only works for demo payments; real SSLCommerz payments confirm via callbacks.
router.post("/demo/confirm", verifyToken, requireRole("patient"), async (req, res, next) => {
  try {
    const { transactionId } = req.body || {};
    const payment = await collection("payments").findOne({ transactionId });
    if (!payment) return res.status(404).json({ success: false, message: "Payment not found." });
    if (payment.patientId !== req.user._id) {
      return res.status(403).json({ success: false, message: "Forbidden: this is not your payment." });
    }
    if (payment.gateway !== "demo") {
      return res.status(400).json({
        success: false,
        message: "This is an SSLCommerz payment; it confirms through the gateway callback, not the demo endpoint.",
      });
    }
    if (payment.status === "Paid") {
      return res.json({ success: true, demo: true, message: "Payment already completed (demo).", transactionId });
    }
    const result = await markPaid(payment);
    if (!result.ok) return res.status(409).json({ success: false, demo: true, message: result.message });
    res.json({
      success: true,
      demo: true,
      message: "Demo payment successful. Appointment confirmed.",
      transactionId,
      data: result.appointment,
    });
  } catch (err) {
    next(err);
  }
});

// SSLCommerz callbacks (POST form data with tran_id), redirect to client pages.
async function handleCallback(req, res, outcome) {
  const tranId = (req.body && (req.body.tran_id || req.body.transactionId)) || req.query.tran_id;
  const redirectBase = `${clientUrl()}/payment/${outcome}`;
  try {
    if (!tranId) return res.redirect(`${redirectBase}?error=missing_transaction`);
    const payment = await collection("payments").findOne({ transactionId: tranId });
    if (!payment) return res.redirect(`${redirectBase}?error=payment_not_found`);

    if (outcome === "success") {
      // When keys exist, verify with SSLCommerz validation API before trusting the callback.
      if (sslConfigured() && req.body && req.body.val_id) {
        const params = new URLSearchParams({
          val_id: req.body.val_id,
          store_id: process.env.SSLCOMMERZ_STORE_ID,
          store_passwd: process.env.SSLCOMMERZ_STORE_PASSWORD,
          format: "json",
        });
        const valRes = await fetch(`${sslBaseUrl()}/validator/api/validationserverAPI.php?${params}`);
        const valData = await valRes.json().catch(() => ({}));
        if (!["VALID", "VALIDATED"].includes(valData.status)) {
          await markFailed(payment, "Failed");
          return res.redirect(`${clientUrl()}/payment/fail?tran_id=${tranId}&error=validation_failed`);
        }
      }
      const result = await markPaid(payment);
      if (!result.ok) {
        return res.redirect(`${clientUrl()}/payment/fail?tran_id=${tranId}&error=${encodeURIComponent(result.message)}`);
      }
      return res.redirect(`${redirectBase}?tran_id=${tranId}`);
    }

    await markFailed(payment, outcome === "cancel" ? "Cancelled" : "Failed");
    return res.redirect(`${redirectBase}?tran_id=${tranId}`);
  } catch (err) {
    console.error("[payments] callback error:", err.message);
    return res.redirect(`${clientUrl()}/payment/fail?error=server_error`);
  }
}

router.post("/success", (req, res) => handleCallback(req, res, "success"));
router.get("/success", (req, res) => handleCallback(req, res, "success"));
router.post("/fail", (req, res) => handleCallback(req, res, "fail"));
router.get("/fail", (req, res) => handleCallback(req, res, "fail"));
router.post("/cancel", (req, res) => handleCallback(req, res, "cancel"));
router.get("/cancel", (req, res) => handleCallback(req, res, "cancel"));
// IPN: acknowledge; the success callback + validation already update records.
router.post("/ipn", (req, res) => res.json({ success: true, message: "IPN received." }));

// GET /api/payments/my (patient payment history)
router.get("/my", verifyToken, requireRole("patient"), async (req, res, next) => {
  try {
    const data = await collection("payments").find(
      { patientId: req.user._id },
      { sort: { createdAt: -1 } }
    );
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
