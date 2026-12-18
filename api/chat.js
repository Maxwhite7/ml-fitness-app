// /api/chat — server-side proxy to the Claude API for Blu and the Workout Builder.
//
// What this protects against:
//  • Only people signed in to ML Fitness can use it (the app's login token is checked).
//  • The model and the size limits are chosen here, not by the browser, so nobody can
//    run expensive requests on your Anthropic account.
//  • No cross-site access: other websites can't call it from a visitor's browser.
//
// Vercel → Settings → Environment Variables needs:
//  • ANTHROPIC_API_KEY    your key from console.anthropic.com
//                         (the older name VITE_ANTHROPIC_KEY also still works)
// Optional:
//  • SUPABASE_JWT_SECRET  lets logins be checked without a round trip to Supabase.
//                         If it's missing or wrong, Supabase itself is asked instead.
//  • ANTHROPIC_MODEL      defaults to claude-sonnet-5-5

import crypto from "crypto";

const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
// Same public values the app itself uses
const SUPABASE_URL = process.env.SUPABASE_URL || "https://rdklpaqlkbpmmxvmzppj.supabase.co";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJka2xwYXFsa2JwbW14dm16cHBqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzE1MjM2MDUsImV4cCI6MjA4NzA5OTYwNX0.6Hwgvz4CHANbYXciRp_T7aQwXhOIB2KAVwjsdxUn_d0";
const MAX_TOKENS = 2000;      // upper limit per reply
const MAX_MESSAGES = 40;      // conversation turns sent per request
const MAX_CHARS = 60000;      // total text size per request

function b64urlDecode(str) {
  return Buffer.from(str.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

// Checks an HS256 token signed with the Supabase JWT secret. Returns its payload, or null.
function verifyToken(token, secret) {
  const parts = (token || "").split(".");
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  let head;
  try { head = JSON.parse(b64urlDecode(header).toString("utf8")); } catch { return null; }
  if (head.alg !== "HS256") return null;
  const expected = crypto.createHmac("sha256", secret).update(`${header}.${payload}`).digest();
  const given = b64urlDecode(signature);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let data;
  try { data = JSON.parse(b64urlDecode(payload).toString("utf8")); } catch { return null; }
  if (data.exp && Date.now() / 1000 > data.exp) return null;
  // The public anon key is signed with the same secret — it must not count as a login
  if (data.role === "anon" && !data.app_role) return null;
  return data;
}

// Reads a token's contents without checking it (only used after it has been checked)
function readPayload(token) {
  try { return JSON.parse(b64urlDecode(token.split(".")[1]).toString("utf8")); } catch { return null; }
}

// Asks Supabase whether the token is a valid login — the same check the database applies
async function verifyWithSupabase(token) {
  const payload = readPayload(token);
  if (!payload) return false;
  if (payload.exp && Date.now() / 1000 > payload.exp) return false;
  if (payload.role === "anon" && !payload.app_role) return false; // the public key is not a login
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/clients?select=id&limit=1`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: "Bearer " + token },
    });
    if (r.ok) return true;
    const text = await r.text();
    // Bad or expired tokens are rejected with a JWT error; anything else (e.g. table permissions) still proves the login is genuine
    return !(r.status === 401 && /JW[ST]|PGRST30/i.test(text));
  } catch { return false; }
}

const fail = (res, status, message) => res.status(status).json({ error: { message } });

export default async function handler(req, res) {
  if (req.method !== "POST") return fail(res, 405, "Method not allowed");

  const apiKey = (process.env.ANTHROPIC_API_KEY || process.env.VITE_ANTHROPIC_KEY || "").trim();
  const jwtSecret = (process.env.SUPABASE_JWT_SECRET || "").trim().replace(/^["']|["']$/g, "");
  if (!apiKey) return fail(res, 500, "Server setup: ANTHROPIC_API_KEY is missing in Vercel.");

  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return fail(res, 401, "Please sign out and sign back in, then try again.");
  const ok = (jwtSecret && verifyToken(token, jwtSecret)) || await verifyWithSupabase(token);
  if (!ok) return fail(res, 401, "Please sign out and sign back in, then try again.");

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
  const messages = Array.isArray(body.messages) ? body.messages.slice(-MAX_MESSAGES) : [];
  const cleanMessages = messages
    .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map(m => ({ role: m.role, content: m.content }));
  // The conversation must start with a user turn
  while (cleanMessages.length && cleanMessages[0].role !== "user") cleanMessages.shift();
  if (!cleanMessages.length) return fail(res, 400, "No message to send.");

  const system = typeof body.system === "string" ? body.system : "";
  const size = system.length + cleanMessages.reduce((n, m) => n + m.content.length, 0);
  if (size > MAX_CHARS) return fail(res, 413, "That request is too long.");

  const max_tokens = Math.min(Math.max(parseInt(body.max_tokens, 10) || 1000, 1), MAX_TOKENS);

  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ model: MODEL, max_tokens, system, messages: cleanMessages }),
    });
    const data = await response.json();
    return res.status(response.status).json(data);
  } catch (e) {
    return fail(res, 502, "Couldn't reach the AI service. Try again in a moment.");
  }
}
