// CareSync AI Health Assistant.
// Uses the Gemini API when GEMINI_API_KEY is set; otherwise a rule-based
// symptom -> department triage fallback. Always returns a recommended
// department, suggested specialists from the database, and a disclaimer.
const express = require("express");
const { collection } = require("../db");
const { optionalAuth } = require("../middleware/auth");

const router = express.Router();

const DISCLAIMER =
  "This AI guidance is for initial triage only and does not replace professional medical advice, diagnosis or treatment. If symptoms are severe or worsening, please visit a hospital emergency department immediately.";

const TRIAGE_RULES = [
  { department: "Cardiology", keywords: ["chest pain", "heart", "palpitation", "blood pressure", "hypertension", "breathless", "shortness of breath", "ecg", "cholesterol"] },
  { department: "Neurology", keywords: ["headache", "migraine", "seizure", "epilepsy", "numbness", "weakness in arm", "weakness in leg", "memory", "dizziness", "tremor", "stroke", "nerve"] },
  { department: "Pediatrics", keywords: ["baby", "child", "infant", "toddler", "vaccination", "my son", "my daughter", "newborn"] },
  { department: "Dermatology", keywords: ["skin", "rash", "acne", "eczema", "itching", "hair loss", "allergy", "fungal", "pimple", "dandruff"] },
  { department: "Orthopedics", keywords: ["bone", "joint", "knee", "back pain", "fracture", "shoulder", "arthritis", "sprain", "neck pain", "hip pain"] },
  { department: "General Medicine", keywords: ["fever", "cold", "cough", "diabetes", "thyroid", "gastric", "stomach", "vomiting", "diarrhea", "weakness", "checkup", "flu"] },
];

function ruleBasedTriage(message) {
  const text = String(message).toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const rule of TRIAGE_RULES) {
    const score = rule.keywords.filter((k) => text.includes(k)).length;
    if (score > bestScore) {
      best = rule;
      bestScore = score;
    }
  }
  const department = best ? best.department : "General Medicine";
  return {
    department,
    reply:
      `Based on your symptoms, consulting a ${department} specialist is recommended. ` +
      `A ${department} doctor can examine you properly, run the right tests and confirm the diagnosis. ` +
      `You can book one of the suggested specialists below, or describe your symptoms in more detail for better guidance.`,
  };
}

async function geminiTriage(message) {
  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const departments = TRIAGE_RULES.map((r) => r.department).join(", ");
  const prompt =
    `You are the CareSync AI Health Assistant for a Bangladeshi telehealth platform. ` +
    `A patient says: "${message}". ` +
    `Give brief, empathetic initial triage guidance (3-5 sentences), do not give a definite diagnosis or prescribe specific medicine doses, ` +
    `and recommend exactly one department from: ${departments}. ` +
    `Reply ONLY with valid JSON in this shape: {"reply": "...", "department": "..."}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Gemini API returned ${res.status}`);
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "";
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("Gemini response was not JSON");
  const parsed = JSON.parse(jsonMatch[0]);
  const validDepartments = TRIAGE_RULES.map((r) => r.department);
  if (!String(parsed.reply || "").trim()) throw new Error("Gemini reply was empty");
  return {
    reply: String(parsed.reply || "").trim(),
    department: validDepartments.includes(parsed.department) ? parsed.department : "General Medicine",
  };
}

// POST /api/ai/health-assistant { message }
router.post("/health-assistant", optionalAuth, async (req, res, next) => {
  try {
    const { message } = req.body || {};
    if (typeof message !== "string" || message.trim().length < 3) {
      return res.status(400).json({
        success: false,
        message: "Please describe your symptoms or health question.",
      });
    }

    const messageText = String(message).slice(0, 2000);
    let result;
    let source;
    if (process.env.GEMINI_API_KEY) {
      try {
        result = await geminiTriage(messageText);
        source = "gemini";
      } catch (err) {
        console.error("[ai] Gemini failed, using rule-based fallback:", err.message);
        result = ruleBasedTriage(messageText);
        source = "rule-based-fallback";
      }
    } else {
      result = ruleBasedTriage(messageText);
      source = "rule-based";
    }

    const suggestedSpecialists = await collection("doctors").find(
      { department: result.department, status: "approved" },
      { sort: { rating: -1 }, limit: 3 }
    );

    res.json({
      success: true,
      data: {
        reply: result.reply,
        recommendedDepartment: result.department,
        suggestedSpecialists,
        disclaimer: DISCLAIMER,
        source,
      },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
