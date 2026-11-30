// Chat del asistente W-7 con Groq (función serverless de Vercel, sin dependencias).
// Variables de entorno en Vercel:
//   GROQ_API_KEY        (obligatoria) clave de https://console.groq.com/keys
//   GROQ_MODEL          (opcional)    por defecto openai/gpt-oss-20b
//   GROQ_FALLBACK_MODEL (opcional)    si Groq limita por minuto; por defecto openai/gpt-oss-120b
//   ALLOWED_ORIGINS     (opcional)    dominios extra separados por coma
const { SYSTEM_PROMPT } = require("./_conocimiento");

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-20b";
const FALLBACK = process.env.GROQ_FALLBACK_MODEL || "openai/gpt-oss-120b";
const MAX_MESSAGES = 20;       // últimos mensajes que se mandan al modelo
const MAX_CHARS = 2000;        // largo máximo de cada mensaje
const RATE_LIMIT = 25;         // pedidos por IP…
const RATE_WINDOW = 10 * 60e3; // …cada 10 minutos

const hits = new Map(); // límite simple por instancia
function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > RATE_LIMIT;
}

function allowedOrigin(origin) {
  if (!origin) return true; // mismo origen en algunos navegadores
  try {
    const host = new URL(origin).hostname;
    const extra = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    return host === "localhost" || host === "127.0.0.1" ||
      host === "w7web.vercel.app" || host.endsWith("-ninitgroup-3390s-projects.vercel.app") ||
      extra.includes(host);
  } catch { return false; }
}

function cleanMessages(raw) {
  if (!Array.isArray(raw)) return null;
  const msgs = raw
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, MAX_CHARS) }))
    .filter((m) => m.content)
    .slice(-MAX_MESSAGES);
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") return null;
  return msgs;
}

function callGroq(key, model, messages) {
  const payload = {
    model,
    messages: [{ role: "system", content: SYSTEM_PROMPT }, ...messages],
    temperature: 0.5,
    max_completion_tokens: 450, // respuestas cortas; también cuenta para el límite por minuto
  };
  if (model.startsWith("openai/gpt-oss")) {
    payload.reasoning_effort = "low";  // respuestas rápidas
    payload.include_reasoning = false; // no devolver el razonamiento interno
  }
  return fetch(GROQ_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const GENERIC = "No pude responder ahora. Probá de nuevo en un ratito.";

module.exports = async (req, res) => {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return res.status(405).json({ error: "Método no permitido" }); }
  if (!allowedOrigin(req.headers.origin)) return res.status(403).json({ error: "Origen no permitido" });

  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "anon";
  if (limited(ip)) return res.status(429).json({ error: "Muchos mensajes seguidos. Probá de nuevo en unos minutos." });

  const key = process.env.GROQ_API_KEY;
  if (!key) { console.error("Falta GROQ_API_KEY"); return res.status(502).json({ error: GENERIC }); }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
  const messages = cleanMessages(body && body.messages);
  if (!messages) return res.status(400).json({ error: "Mensaje inválido." });

  try {
    let r = await callGroq(key, MODEL, messages);
    // Límite por minuto de Groq: reintento corto y, si sigue, modelo de respaldo
    if (r.status === 429) {
      const secs = parseFloat(r.headers.get("retry-after") || "1");
      if (secs <= 3) { await wait(Math.max(300, secs * 1000)); r = await callGroq(key, MODEL, messages); }
    }
    if (r.status === 429 && FALLBACK && FALLBACK !== MODEL) {
      console.warn("Groq 429: uso modelo de respaldo", FALLBACK);
      r = await callGroq(key, FALLBACK, messages);
    }
    if (!r.ok) {
      console.error("Groq error", r.status, await r.text().catch(() => ""));
      return res.status(502).json({ error: GENERIC });
    }
    const data = await r.json();
    const reply = (data.choices?.[0]?.message?.content || "").replace(/[‐‑]/g, "-").trim();
    if (!reply) { console.error("Groq sin texto", JSON.stringify(data).slice(0, 500)); return res.status(502).json({ error: GENERIC }); }
    return res.status(200).json({ reply });
  } catch (e) {
    console.error("Groq sin conexión", e);
    return res.status(502).json({ error: GENERIC });
  }
};
