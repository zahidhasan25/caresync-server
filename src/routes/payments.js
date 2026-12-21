// Payment integration: Stripe Checkout (test mode) when STRIPE_SECRET_KEY is
// set, else SSLCommerz sandbox when store credentials are set, otherwise a
// clearly-labelled DEMO flow so booking -> payment -> confirmed is testable
// locally without keys. Demo payments never pretend to be real gateway
// responses (gateway field is "demo", response has demo: true).
const express = require("express");
const crypto = require("crypto");
const { collection, newId } = require("../db");
const { verifyToken, requireRole } = require("../middleware/auth");
const { confirmedCollision } = require("./appointments");
const { makeMutex } = require("../utils");
const initLock = makeMutex();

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
function stripeConfigured() {
  return Boolean(process.env.STRIPE_SECRET_KEY);
}
// Which gateway a new payment uses. Stripe wins when its key is present so
// the assignment's Stripe option works even without SSLCommerz store keys.
function activeGateway() {
  if (stripeConfigured()) return "stripe";
  if (sslConfigured()) return "sslcommerz";
  return "demo";
}
function sslBaseUrl() {
  return process.env.SSLCOMMERZ_IS_LIVE === "true"
    ? "https://securepay.sslcommerz.com"
    : "https://sandbox.sslcommerz.com";
}

// In-process lock so two simultaneous payment confirmations for the same
// slot cannot both pass the collision check (Mongo also has a partial
// unique index on confirmed appointments as a backstop).
let markPaidChain = Promise.resolve();
function markPaid(payment) {
  const run = () => markPaidLocked(payment);
  const result = markPaidChain.then(run, run);
  markPaidChain = result.catch(() => {});
  return result;
}

// Mark a payment Paid and confirm its appointment, respecting double-booking.
async function markPaidLocked(payment) {
  const appointments = collection("appointments");
  const appointment = await appointments.findOne({ _id: payment.appointmentId });
  if (!appointment) return { ok: false, message: "Appointment not found for this payment." };
  if (appointment.status === "Cancelled") {
    return { ok: false, message: "This appointment was cancelled and cannot be confirmed." };
  }
  if (appointment.paymentStatus === "Paid" && appointment.status !== "Pending") {
    return { ok: true, appointment };
  }
  if (!["Pending", "Confirmed"].includes(appointment.status)) {
    return { ok: false, message: `This appointment is ${appointment.status} and cannot be confirmed by payment.` };
  }
  const collision = await confirmedCollision(
    appointment.doctorId, appointment.date, appointment.startTime, appointment._id, appointment.endTime
  );
  if (collision) {
    return {
      ok: false,
      message: "This slot was already confirmed by another patient. Please contact support for a refund/reschedule.",
    };
  }
  const now = new Date().toISOString();
  // Conditional claim: only an unpaid payment can transition to Paid.
  const claim = await collection("payments").updateOne(
    { _id: payment._id, status: { $ne: "Paid" } },
    { $set: { status: "Paid", paidAt: now, updatedAt: now } }
  );
  if (!claim.modifiedCount) {
    const fresh = await collection("payments").findOne({ _id: payment._id });
    if (fresh && fresh.status === "Paid") return { ok: true, appointment };
    return { ok: false, message: "Payment could not be completed. Please try again." };
  }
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
    { _id: payment._id, status: { $ne: "Paid" } },
    { $set: { status, updatedAt: now } }
  );
  // Appointment stays Pending/Unpaid so the patient can retry payment.
}

// POST /api/payments/init (patient) { appointmentId }
router.post("/init", verifyToken, requireRole("patient"), (req, res, next) => initLock(() => initPayment(req, res, next)));
async function initPayment(req, res, next) {
  try {
    const { appointmentId } = req.body || {};
    if (typeof appointmentId !== "string" || !appointmentId) {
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
    if (!["Pending", "Confirmed"].includes(appointment.status)) {
      return res.status(400).json({
        success: false,
        message: `This appointment is ${appointment.status} and cannot be paid.`,
      });
    }

    {
      // Reuse an existing unpaid session instead of creating a second
      // payable session for the same appointment (double-charge risk).
      const gateway = activeGateway();
      const existing = await collection("payments").findOne({
        appointmentId: appointment._id, status: "Unpaid", gateway,
      });
      if (existing && (gateway === "demo" || existing.paymentUrl)) {
        return res.json({
          success: true, demo: gateway === "demo", gateway: existing.gateway,
          message: "Payment already started for this appointment.",
          transactionId: existing.transactionId, amount: existing.amount,
          currency: "BDT",
          ...(gateway === "demo"
            ? { confirmEndpoint: "/api/payments/demo/confirm" }
            : { paymentUrl: existing.paymentUrl }),
        });
      }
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
      gateway: activeGateway(),
      createdAt: new Date().toISOString(),
      paidAt: null,
    };
    await collection("payments").insertOne(payment);

    if (payment.gateway === "stripe") {
      return startStripeCheckout(req, res, payment, appointment);
    }

    if (payment.gateway === "demo") {
      // DEMO flow (no gateway keys configured).
      return res.json({
        success: true,
        demo: true,
        gateway: "demo",
        message:
          "No payment gateway keys are configured, so this is a DEMO payment. Call POST /api/payments/demo/confirm with the transactionId to simulate a successful payment.",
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
      signal: AbortSignal.timeout(20000),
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
    await collection("payments").updateOne(
      { _id: payment._id },
      { $set: { paymentUrl: sslData.GatewayPageURL, updatedAt: new Date().toISOString() } }
    );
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
}

// POST /api/payments/demo/confirm (patient) { transactionId }
// Only works for demo payments; real SSLCommerz payments confirm via callbacks.
router.post("/demo/confirm", verifyToken, requireRole("patient"), async (req, res, next) => {
  try {
    const { transactionId } = req.body || {};
    if (typeof transactionId !== "string" || !transactionId) {
      return res.status(400).json({ success: false, message: "transactionId is required." });
    }
    const payment = await collection("payments").findOne({ transactionId });
    if (!payment) return res.status(404).json({ success: false, message: "Payment not found." });
    if (payment.patientId !== req.user._id) {
      return res.status(403).json({ success: false, message: "Forbidden: this is not your payment." });
    }
    if (activeGateway() !== "demo") {
      return res.status(400).json({
        success: false,
        message: "A real payment gateway is configured, so demo payment confirmation is disabled.",
      });
    }
    if (payment.gateway !== "demo") {
      return res.status(400).json({
        success: false,
        message: "This is a gateway payment; it confirms through the gateway callback, not the demo endpoint.",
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


// ---- Stripe Checkout (test mode) ----
// Uses Stripe's REST API directly (no SDK dependency). The patient pays on
// Stripe's hosted page with a test card (4242 4242 4242 4242); Stripe then
// redirects back to /api/payments/stripe/success, where we re-fetch the
// Checkout Session from Stripe and only confirm if Stripe itself says the
// session is paid, for this transaction, amount and currency.
async function stripeApi(path, form) {
  // GETs (session verification) retry on network failure: a transient
  // fetch error must not fail a payment Stripe already collected.
  const attempts = form ? 1 : 4;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await stripeApiOnce(path, form);
    } catch (err) {
      lastError = err;
      if (attempt < attempts) await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
  throw lastError;
}

async function stripeApiOnce(path, form) {
  const res = await fetch(`https://api.stripe.com${path}`, {
    method: form ? "POST" : "GET",
    signal: AbortSignal.timeout(20000),
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: form || undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = (data.error && data.error.message) || `Stripe request failed (${res.status})`;
    throw new Error(message);
  }
  return data;
}

async function startStripeCheckout(req, res, payment, appointment) {
  const form = new URLSearchParams({
    mode: "payment",
    success_url: `${serverUrl(req)}/api/payments/stripe/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${clientUrl()}/payment/cancel?tran_id=${encodeURIComponent(payment.transactionId)}`,
    client_reference_id: payment.transactionId,
    customer_email: req.user.email,
    "metadata[transactionId]": payment.transactionId,
    "metadata[appointmentId]": appointment._id,
    "payment_intent_data[metadata][transactionId]": payment.transactionId,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "bdt",
    "line_items[0][price_data][unit_amount]": String(Math.round(Number(payment.amount) * 100)),
    "line_items[0][price_data][product_data][name]":
      `CareSync consultation with ${appointment.doctorName}`,
    "line_items[0][price_data][product_data][description]":
      `${appointment.department || "Specialist"} consultation on ${appointment.date} at ${appointment.startTime}`,
  });
  let session;
  try {
    session = await stripeApi("/v1/checkout/sessions", form);
  } catch (err) {
    console.error("[stripe] session failed:", err.message);
    await markFailed(payment, "Failed");
    return res.status(502).json({
      success: false,
      message: "Could not start Stripe payment session. Please try again.",
    });
  }
  await collection("payments").updateOne(
    { _id: payment._id },
    { $set: { paymentUrl: session.url, stripeSessionId: session.id, updatedAt: new Date().toISOString() } }
  );
  return res.json({
    success: true,
    demo: false,
    gateway: "stripe",
    transactionId: payment.transactionId,
    amount: payment.amount,
    currency: "BDT",
    paymentUrl: session.url,
  });
}

// Stripe redirects the patient's browser here after Checkout. Never trust
// the redirect alone: fetch the session from Stripe and verify it.
router.get("/stripe/success", async (req, res) => {
  const fail = (error) => res.redirect(`${clientUrl()}/payment/fail?error=${encodeURIComponent(error)}`);
  try {
    const sessionId = typeof req.query.session_id === "string" ? req.query.session_id : null;
    if (!sessionId || !stripeConfigured()) return fail("validation_missing");
    const session = await stripeApi(`/v1/checkout/sessions/${encodeURIComponent(sessionId)}`);
    const tranId = session.metadata && session.metadata.transactionId;
    if (!tranId) return fail("payment_not_found");
    const payment = await collection("payments").findOne({ transactionId: tranId });
    if (!payment || payment.gateway !== "stripe") return fail("payment_not_found");
    const valid =
      session.payment_status === "paid" &&
      session.status === "complete" &&
      String(session.currency || "").toLowerCase() === "bdt" &&
      Math.abs(Number(session.amount_total) - Math.round(Number(payment.amount) * 100)) < 1;
    if (!valid) {
      await markFailed(payment, "Failed");
      return res.redirect(
        `${clientUrl()}/payment/fail?tran_id=${encodeURIComponent(tranId)}&error=validation_failed`
      );
    }
    await collection("payments").updateOne(
      { _id: payment._id },
      { $set: { stripePaymentIntentId: session.payment_intent || null, updatedAt: new Date().toISOString() } }
    );
    const result = await markPaid(payment);
    if (!result.ok) {
      return res.redirect(
        `${clientUrl()}/payment/fail?tran_id=${encodeURIComponent(tranId)}&error=${encodeURIComponent(result.message)}`
      );
    }
    return res.redirect(`${clientUrl()}/payment/success?tran_id=${encodeURIComponent(tranId)}`);
  } catch (err) {
    console.error("[stripe] success verification error:", err.message);
    return fail("server_error");
  }
});

async function validateWithSslCommerz(valId, payment) {
  try {
    const params = new URLSearchParams({
      val_id: valId,
      store_id: process.env.SSLCOMMERZ_STORE_ID,
      store_passwd: process.env.SSLCOMMERZ_STORE_PASSWORD,
      format: "json",
    });
    const valRes = await fetch(`${sslBaseUrl()}/validator/api/validationserverAPI.php?${params}`, {
      signal: AbortSignal.timeout(15000),
    });
    const valData = await valRes.json().catch(() => ({}));
    return (
      ["VALID", "VALIDATED"].includes(valData.status) &&
      String(valData.tran_id) === String(payment.transactionId) &&
      Math.abs(Number(valData.amount) - Number(payment.amount)) < 0.01 &&
      String(valData.currency || "BDT").toUpperCase() === "BDT"
    );
  } catch (err) {
    console.error("[sslcommerz] validation error:", err.message);
    return false;
  }
}

// SSLCommerz callbacks (POST form data with tran_id), redirect to client pages.
async function handleCallback(req, res, outcome) {
  const rawTran = (req.body && (req.body.tran_id || req.body.transactionId)) || req.query.tran_id;
  const tranId = typeof rawTran === "string" ? rawTran : null;
  const redirectBase = `${clientUrl()}/payment/${outcome}`;
  try {
    if (!tranId) return res.redirect(`${redirectBase}?error=missing_transaction`);
    const payment = await collection("payments").findOne({ transactionId: tranId });
    if (!payment) return res.redirect(`${redirectBase}?error=payment_not_found`);

    if (outcome === "success") {
      // Demo payments confirm only through the authenticated demo endpoint,
      // never through a bare callback URL anyone could guess/share.
      if (payment.gateway !== "sslcommerz") {
        return res.redirect(`${clientUrl()}/payment/fail?tran_id=${encodeURIComponent(tranId)}&error=demo_requires_checkout`);
      }
      // Real gateway: never trust the callback alone. Require val_id and
      // verify status, transaction id and amount with SSLCommerz.
      if (!sslConfigured() || !(req.body && typeof req.body.val_id === "string" && req.body.val_id)) {
        return res.redirect(`${clientUrl()}/payment/fail?tran_id=${encodeURIComponent(tranId)}&error=validation_missing`);
      }
      const valid = await validateWithSslCommerz(req.body.val_id, payment);
      if (!valid) {
        await markFailed(payment, "Failed");
        return res.redirect(`${clientUrl()}/payment/fail?tran_id=${encodeURIComponent(tranId)}&error=validation_failed`);
      }
      const result = await markPaid(payment);
      if (!result.ok) {
        return res.redirect(`${clientUrl()}/payment/fail?tran_id=${encodeURIComponent(tranId)}&error=${encodeURIComponent(result.message)}`);
      }
      return res.redirect(`${redirectBase}?tran_id=${encodeURIComponent(tranId)}`);
    }

    await markFailed(payment, outcome === "cancel" ? "Cancelled" : "Failed");
    return res.redirect(`${redirectBase}?tran_id=${encodeURIComponent(tranId)}`);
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
// IPN: server-to-server notification. Process it for real (validated the
// same way as the success callback) so a payment still confirms even if
// the patient's browser never returns to the success URL.
router.post("/ipn", async (req, res) => {
  try {
    const rawTran = req.body && (req.body.tran_id || req.body.transactionId);
    const tranId = typeof rawTran === "string" ? rawTran : null;
    if (!tranId || !sslConfigured()) return res.json({ success: true, message: "IPN received." });
    const payment = await collection("payments").findOne({ transactionId: tranId });
    if (!payment || payment.gateway !== "sslcommerz" || payment.status === "Paid") {
      return res.json({ success: true, message: "IPN received." });
    }
    if (typeof req.body.val_id === "string" && req.body.val_id && (await validateWithSslCommerz(req.body.val_id, payment))) {
      await markPaid(payment);
    }
    return res.json({ success: true, message: "IPN processed." });
  } catch (err) {
    console.error("[payments] IPN error:", err.message);
    return res.json({ success: true, message: "IPN received." });
  }
});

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
