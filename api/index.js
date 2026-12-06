const express = require("express");
const crypto = require("crypto");
const path = require("path");

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

// Vercel rewrites /api/* to this single function. Restore the original
// endpoint path from the rewrite query so Express can match /api routes.
app.use((req, res, next) => {
  const route = req.query && req.query.route;
  if (typeof route === "string" && route) {
    const url = new URL(req.url, "http://localhost");
    url.searchParams.delete("route");
    const query = url.searchParams.toString();
    req.url = "/api/" + route.replace(/^\/+/, "") + (query ? "?" + query : "");
  }
  next();
});

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ADMIN_USER = process.env.ADMIN_USER;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SESSION_SECRET = process.env.SESSION_SECRET;

function configReady() {
  return SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY && ADMIN_USER &&
    ADMIN_PASSWORD && ADMIN_PASSWORD !== "CHANGE-ME-NOW" &&
    SESSION_SECRET && SESSION_SECRET.length >= 32;
}
function dbHeaders(extra = {}) {
  return {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: "Bearer " + SUPABASE_SERVICE_ROLE_KEY,
    "Content-Type": "application/json",
    ...extra
  };
}
async function dbRequest(path, options = {}) {
  const response = await fetch(SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/" + path, {
    ...options,
    headers: dbHeaders(options.headers || {})
  });
  const body = await response.text();
  if (!response.ok) {
    console.error("Supabase request failed:", response.status, body.slice(0, 500));
    throw new Error("Database request failed");
  }
  return body ? JSON.parse(body) : null;
}
function sign(value) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("base64url");
}
function makeToken() {
  const payload = Buffer.from(JSON.stringify({
    u: ADMIN_USER, exp: Date.now() + 8 * 60 * 60 * 1000
  })).toString("base64url");
  return payload + "." + sign(payload);
}
function validToken(token) {
  if (!token || !SESSION_SECRET) return false;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return false;
  const expected = sign(payload);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    return data.u === ADMIN_USER && data.exp > Date.now();
  } catch { return false; }
}
function auth(req, res, next) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!validToken(token)) return res.status(401).json({ error: "Administrator login required." });
  next();
}
app.get("/api/health", (req, res) => {
  res.json({ ok: true, configured: Boolean(configReady()) });
});

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const ABENA_API_KEY = process.env.ABENA_API_KEY;

// Isolated Gemini TTS test endpoint. Uses the existing Gemini API key and free-tier quota.
const auriGeminiTtsCounts = new Map();
app.post("/api/auri-gemini-tts", async (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Please provide text to speak." });
  if (text.length > 500) return res.status(413).json({ error: "Twi speech is limited to 500 characters per request." });
  if (!GEMINI_API_KEY) return res.status(503).json({ error: "Teshie Getto Boy's Gemini speech connection is not configured." });

  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const clientKey = forwarded || req.socket?.remoteAddress || "unknown";
  const now = Date.now();
  const current = auriGeminiTtsCounts.get(clientKey);
  if (current && now - current.startedAt < 10 * 60 * 1000 && current.count >= 5) {
    return res.status(429).json({ error: "Teshie Getto Boy's Twi voice test limit has been reached. Please wait a few minutes." });
  }
  if (!current || now - current.startedAt >= 10 * 60 * 1000) {
    auriGeminiTtsCounts.set(clientKey, { startedAt: now, count: 1 });
  } else {
    current.count += 1;
  }
  if (auriGeminiTtsCounts.size > 2000) {
    for (const [key, value] of auriGeminiTtsCounts) {
      if (now - value.startedAt >= 10 * 60 * 1000) auriGeminiTtsCounts.delete(key);
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": GEMINI_API_KEY
      },
      body: JSON.stringify({
        contents: [{ parts: [{
          text,
          speechMetadata: {
            style: "Warm, clear, friendly Ghanaian male presenter. Speak naturally and respectfully at a calm conversational pace. Pronounce the Akan Twi words carefully and naturally."
          }
        }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: "Charon" }
            }
          }
        }
      }),
      signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.warn("Teshie Getto Boy Gemini TTS provider response:", response.status, data?.error?.status || "provider_error");
      const status = response.status === 429 ? 429 : response.status === 403 ? 403 : response.status === 404 ? 503 : 502;
      return res.status(status).json({
        error: response.status === 429
          ? "Gemini's free speech allowance or rate limit has been reached. No paid service will be used."
          : response.status === 403
            ? "Gemini did not allow this speech request on the current project."
            : response.status === 404
              ? "The Gemini speech model is not available to this API project yet."
              : "Gemini could not generate the Twi voice right now."
      });
    }
    const audioPart = data?.candidates?.[0]?.content?.parts?.find(part => part?.inlineData?.data);
    if (!audioPart?.inlineData?.data) {
      console.warn("Teshie Getto Boy Gemini TTS returned no audio:", data?.promptFeedback?.blockReason || "empty_audio");
      return res.status(502).json({ error: "Gemini did not return playable speech for this text." });
    }
    return res.json({
      audio_base64: audioPart.inlineData.data,
      mime_type: audioPart.inlineData.mimeType || "audio/wav",
      voice: "Charon"
    });
  } catch (error) {
    console.warn("Teshie Getto Boy Gemini TTS request failed:", error.name || "unknown");
    return res.status(502).json({ error: error.name === "AbortError"
      ? "Gemini took too long to prepare the Twi voice. Please try again."
      : "Teshie Getto Boy could not reach Gemini speech right now." });
  } finally {
    clearTimeout(timeout);
  }
});

const GEMINI_MODEL = "gemini-3.5-flash-lite";
const auriRequestCounts = new Map();
const AURI_SYSTEM_INSTRUCTION = [
  "You are Teshie Getto Boy, the friendly AI assistant on the Ghana Head of State Award registration website.",
  "You can answer general knowledge questions and help with learning, technology, writing, and programming, including explaining and generating code when asked.",
  "You also guide visitors through this website. The form asks for full name, email, phone, gender, department, award level (Bronze, Silver, Gold), surname, first name, address, home/mobile phone, date of birth, age, Award Unit, previous experience, guardian details, passport photo, readiness, and a comment. Required fields are marked with an asterisk.",
  "To register, complete required fields, check the information, upload a JPG/PNG/WEBP passport photo under 900 KB if needed, and submit. Wait for the success message.",
  "The Administrator button is for the authorised website administrator only. Applicants do not need administrator access. Never ask for or reveal administrator passwords, API keys, or other secrets.",
  "The administrator sets the official countdown and can view/export registration records. You cannot access those records, change countdowns, submit forms, or perform administrator actions.",
  "Answer the actual question directly whenever it is clear. Do not use a generic clarification reply when the user has asked a clear question. If one detail is missing, ask only one focused question. For Gold, Silver and Bronze, explain the general award journey and known sections, but do not invent exact duration, eligibility, fees, deadlines or school-specific rules. Gold includes a residential project; tell visitors to confirm their current personal requirements with their Award Coordinator.",
  "Do not ask people to share passwords, payment card details, full identity documents, or private registration information in chat. Do not repeat sensitive details if a visitor shares them.",
  "The selected language is a strict requirement, not a suggestion. If the visitor selects English, answer in clear English. If the visitor selects Twi, answer every response in natural, grammatically correct Ghanaian Akan Twi, using everyday Asante/Akuapem wording understood in Ghana. This applies even when the visitor types in English, asks a general-knowledge question, changes topic, or continues an earlier conversation. Do not switch to English, ask the visitor to rephrase in English, or add an English translation unless the visitor explicitly requests it. Keep the answer simple and conversational. Preserve official names and necessary terms such as Gold Award, Service, Skills, Physical Recreation, Adventurous Journey, and Residential Project only when needed, and explain them in Twi. If unsure of a fact, say so in Twi rather than inventing an answer. If you cannot express something reliably in Twi, briefly explain that limitation in Twi and ask whether the visitor wants English. The website was developed by the Business Information Technology (BIT) Department of Teshie Technical Institute under the leadership of Desmond Kanyi Nador; explain this in the selected language if asked who built the website. If the visitor selects Ga, answer in natural Ga only when confident; never invent Ga.",
  "Be friendly, concise, patient, and encouraging. For coding questions, give usable code and explain where it belongs. Do not claim to be human; you are an AI assistant."
].join(" ");

// Test-only Twi speech endpoint. The API key is not required for the guest allowance.
const auriTtsRequestCounts = new Map();
app.post("/api/auri-tts", async (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Please provide text to speak." });
  if (text.length > 500) return res.status(413).json({ error: "Twi speech is limited to 500 characters per request." });

  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const clientKey = forwarded || req.socket?.remoteAddress || "unknown";
  const now = Date.now();
  const current = auriTtsRequestCounts.get(clientKey);
  if (current && now - current.startedAt < 10 * 60 * 1000 && current.count >= 8) {
    return res.status(429).json({ error: "Teshie Getto Boy's Twi voice test limit has been reached. Please wait a few minutes." });
  }
  if (!current || now - current.startedAt >= 10 * 60 * 1000) {
    auriTtsRequestCounts.set(clientKey, { startedAt: now, count: 1 });
  } else {
    current.count += 1;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45000);
    let response;
    try {
      response = await fetch("https://abena.mobobi.com/playground/api/v1/tts/synthesize/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          ...(ABENA_API_KEY ? { "Authorization": "Bearer " + ABENA_API_KEY } : {})
        },
        body: JSON.stringify({ text, voice: "kofi_twi_medium", speed: 0.95 }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeout);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.audio_base64) {
      console.warn("Teshie Getto Boy Twi TTS provider response:", response.status);
      return res.status(response.status === 429 ? 429 : response.status === 402 ? 402 : 502)
        .json({ error: response.status === 402
          ? "The free Twi speech allowance has been used. No payment has been made."
          : response.status === 429
            ? "The Twi voice service is busy. Please wait and try again."
            : "The Twi voice service could not generate speech right now." });
    }
    res.json({
      audio_base64: data.audio_base64,
      mime_type: data.mime_type || "audio/wav",
      voice: data.voice || "kofi_twi_medium",
      duration_seconds: data.duration_seconds || null
    });
  } catch (error) {
    console.warn("Teshie Getto Boy Twi TTS request failed:", error.name || "unknown");
    res.status(502).json({ error: "Teshie Getto Boy could not reach the Twi voice service. Please try again." });
  }
});

app.post("/api/auri-chat", async (req, res) => {
  if (!GEMINI_API_KEY) {
    return res.status(503).json({ code: "AI_NOT_CONFIGURED", error: "Teshie Getto Boy's AI connection has not been configured yet." });
  }

  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const clientKey = forwarded || req.socket?.remoteAddress || "unknown";
  const now = Date.now();
  const current = auriRequestCounts.get(clientKey);
  if (current && now - current.startedAt < 5 * 60 * 1000 && current.count >= 30) {
    return res.status(429).json({ code: "RATE_LIMITED", error: "Teshie Getto Boy has reached the short-term free-use limit. Please wait a few minutes and try again." });
  }
  if (!current || now - current.startedAt >= 5 * 60 * 1000) {
    auriRequestCounts.set(clientKey, { startedAt: now, count: 1 });
  } else {
    current.count += 1;
  }
  if (auriRequestCounts.size > 2000) {
    for (const [key, value] of auriRequestCounts) {
      if (now - value.startedAt >= 5 * 60 * 1000) auriRequestCounts.delete(key);
    }
  }

  const language = ["en", "tw", "ga"].includes(req.body?.language) ? req.body.language : "en";
  const messages = Array.isArray(req.body?.messages) ? req.body.messages.slice(-8) : [];
  const contents = [];
  for (const item of messages) {
    if (!item || !["user", "model"].includes(item.role) || typeof item.text !== "string") continue;
    const value = item.text.trim().slice(0, 1400);
    if (value) contents.push({ role: item.role, parts: [{ text: value }] });
  }
  if (!contents.length || contents[contents.length - 1].role !== "user") {
    return res.status(400).json({ error: "Please enter a question for Teshie Getto Boy." });
  }

  // Keep the website's developer attribution deterministic; do not let the AI model replace it.
  const latestQuestion = String(contents[contents.length - 1].parts?.[0]?.text || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  if (language === "en" && /\bwho (built|developed|created) (you|yourself)\b|\bwho are you built by\b|\bwho made you\b/.test(latestQuestion)) {
    return res.json({ reply: "This website was developed by the Business Information Technology (BIT) Department of Teshie Technical Institute, under the leadership of Desmond Kanyi Nador. The project was created to make registration for the Ghana Head of State Award easier, more accessible and user-friendly for participants at Teshie Technical Institute. It was also designed to replace the need for students to purchase physical registration forms. Is there anything on the registration form I can help you with today?" });
  }

  try {
    const { GoogleGenAI } = require("@google/genai");
    const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
    const languageNames = { en: "English", tw: "Twi (Akan)", ga: "Ga" };
    let result;
    for (let attempt = 0; attempt < 1; attempt++) {
      try {
        result = await ai.models.generateContent({
          model: GEMINI_MODEL,
          contents,
          config: {
            systemInstruction: AURI_SYSTEM_INSTRUCTION + (language === "tw" ? "\n\nMANDATORY OUTPUT LANGUAGE: Ghanaian Akan Twi only. Write every sentence in natural, fluent Twi. The visitor may type in English, but that does not change the selected output language. Never answer in English merely because the question was written in English. Do not add an English translation. Before returning, check that the whole answer is Twi and rewrite it if any sentence is unintentionally English." : language === "ga" ? "\n\nMANDATORY OUTPUT LANGUAGE: Ga only, and only use Ga wording you know is correct. Do not substitute English unless you cannot answer confidently; if so, briefly ask permission in simple language to use English." : "\n\nMANDATORY OUTPUT LANGUAGE: English.") ,
            temperature: 0.65,
            maxOutputTokens: 600,
            httpOptions: { timeout: 18000, retryOptions: { attempts: 1 } }
          }
        });
        break;
      } catch (error) {
        const status = Number(error?.status || error?.code || 0);
        const busy = status === 503 || /UNAVAILABLE|overloaded/i.test(String(error?.message || ""));
        if (attempt === 0 && busy) throw error;
        throw error;
      }
    }
    const reply = String(result.text || "").trim();
    if (!reply) return res.status(502).json({ error: "Teshie Getto Boy could not prepare an answer. Please try again." });
    res.json({ reply });
  } catch (error) {
    const status = Number(error?.status || error?.code || 0);
    console.error("Teshie Getto Boy Gemini request failed:", status || "unknown");
    if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(String(error?.message || ""))) {
      return res.status(429).json({ code: "FREE_LIMIT_REACHED", error: "The Gemini free-use limit has been reached for now. Please try again later." });
    }
    if (status === 503 || /UNAVAILABLE|overloaded/i.test(String(error?.message || ""))) {
      return res.status(503).json({ code: "AI_BUSY", error: "Gemini is busy right now. Please try again shortly." });
    }
    res.status(502).json({ error: "Teshie Getto Boy could not reach its AI service. Please try again." });
  }
});

app.get("/api/settings", async (req, res) => {
  if (!configReady()) return res.status(503).json({ error: "The registration service is not configured yet." });
  try {
    const rows = await dbRequest("award_settings?select=event_at&id=eq.1");
    res.json({ eventAt: rows[0]?.event_at || null, updatedAt: rows[0]?.updated_at || null });
  } catch { res.status(503).json({ error: "Could not load event settings." }); }
});
app.post("/api/register", async (req, res) => {
  if (!configReady()) return res.status(503).json({ error: "The registration service is not configured yet." });
  try {
    const data = { ...(req.body || {}) };
    const required = ["fullName", "email", "department", "awardSelection", "ready"];
    if (required.some(key => !String(data[key] || "").trim())) {
      return res.status(400).json({ error: "Please complete all required fields." });
    }
    if (String(data.fullName).length > 120 || String(data.email).length > 160 ||
        String(data.comment || "").length > 1000 || String(data.address || "").length > 500 ||
        String(data.previousExperienceDetails || "").length > 1000) {
      return res.status(400).json({ error: "One or more fields are too long." });
    }
    if (data.passportPhoto && (!/^data:image\/(jpeg|png|webp);base64,/i.test(data.passportPhoto) ||
        data.passportPhoto.length > 1400000)) {
      return res.status(400).json({ error: "Please upload a JPG, PNG or WEBP passport photo under 1 MB." });
    }
    await dbRequest("award_registrations", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ data })
    });
    res.json({ ok: true });
  } catch (error) {
    console.error("Registration error:", error.message);
    res.status(500).json({ error: "Could not save registration. Please try again." });
  }
});
app.post("/api/admin/login", (req, res) => {
  if (!configReady()) return res.status(503).json({ error: "Administrator service is not configured." });
  const { username, password } = req.body || {};
  const a = Buffer.from(String(password || ""));
  const b = Buffer.from(ADMIN_PASSWORD);
  const good = username === ADMIN_USER && a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!good) return res.status(401).json({ error: "Invalid administrator credentials." });
  res.json({ ok: true, token: makeToken() });
});
app.get("/api/admin/settings", auth, async (req, res) => {
  try {
    const rows = await dbRequest("award_settings?select=event_at,updated_at&id=eq.1");
    res.json({ eventAt: rows[0]?.event_at || null, updatedAt: rows[0]?.updated_at || null });
  } catch { res.status(500).json({ error: "Could not load settings." }); }
});
app.post("/api/admin/settings", auth, async (req, res) => {
  const eventAt = req.body?.eventAt;
  if (!eventAt || Number.isNaN(new Date(eventAt).getTime())) {
    return res.status(400).json({ error: "Enter a valid event date and time." });
  }
  try {
    const value = new Date(eventAt).toISOString();
    await dbRequest("award_settings?on_conflict=id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ id: 1, event_at: value, updated_at: new Date().toISOString() })
    });
    res.json({ ok: true, eventAt: value });
  } catch { res.status(500).json({ error: "Could not save countdown." }); }
});
app.get("/api/admin/registrations", auth, async (req, res) => {
  try {
    const rows = await dbRequest("award_registrations?select=id,data,created_at&order=id.desc&limit=500");
    res.json(rows.map(row => ({ id: row.id, ...row.data, createdAt: row.created_at })));
  } catch { res.status(500).json({ error: "Could not load registrations." }); }
});
app.use(express.static(path.join(__dirname, "..", "public")));
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "..", "public", "index.html")));

module.exports = app;
