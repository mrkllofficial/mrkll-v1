"use strict";

// Staff authentication for /api/admin/* and the staff area (/admin).
//
// Two sign-in modes, chosen by the server environment (never by the browser):
//
// * Supabase Auth (used when ADMIN_ALLOWED_EMAILS is set): e-mail and
//   password are checked by Supabase Auth on the server (password grant,
//   SUPABASE_URL + an API key), then the e-mail must be on the explicit
//   allowlist ADMIN_ALLOWED_EMAILS (comma-separated). A valid Supabase user
//   who is not on the list gets no access. There is no registration: staff
//   accounts are created by hand in the Supabase dashboard (public sign-ups
//   must be disabled there, docs/admin-and-inquiries.md). The Supabase
//   session is closed straight away; the browser never receives a Supabase
//   token. The shared password below is then not accepted.
// * Studio password (older deployments, when ADMIN_ALLOWED_EMAILS is not
//   set): one password stored ONLY as a scrypt hash in ADMIN_PASSWORD_HASH
//   (`node scripts/admin-password.js`) plus a staff name for the audit log.
//
// After sign-in the browser gets a signed, short-lived session cookie:
// __Host-mrkll_admin — HttpOnly (no JavaScript access), Secure, SameSite=
// Strict (never sent by other sites), Path=/, 12 hours. It is signed with
// ADMIN_SESSION_SECRET (HMAC-SHA256, ≥ 32 characters) and carries the
// staff e-mail (or name) used in the audit log. Changing the allowlist, the
// password or the secret invalidates every session; a session whose e-mail
// is no longer on the allowlist is refused at once.
// Without a complete configuration the staff area is off (503 ADMIN_NOT_CONFIGURED).

const crypto = require("crypto");

const COOKIE = "__Host-mrkll_admin";
const SESSION_SECONDS = 12 * 60 * 60;
const HASH_RE = /^scrypt:(\d+):(\d+):(\d+):([A-Za-z0-9_-]{16,}):([A-Za-z0-9_-]{43,})$/;
const NAME_RE = /^[\p{L}\p{N} .'_-]{1,40}$/u;

class AdminConfigError extends Error {}

const ADMIN_EMAIL_RE = /^[^\s@<>"(),;:]+@[^\s@<>"(),;:]+\.[^\s@<>"(),;:]+$/;

function parseAllowlist(value) {
  const list = String(value || "").split(/[,\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
  for (const e of list) {
    if (!ADMIN_EMAIL_RE.test(e) || e.length > 80) throw new AdminConfigError("ADMIN_ALLOWED_EMAILS contains an invalid e-mail address");
  }
  return [...new Set(list)].sort();
}

function getAdminConfig(env = process.env) {
  const secret = String(env.ADMIN_SESSION_SECRET || "");
  const allowlistRaw = String(env.ADMIN_ALLOWED_EMAILS || "").trim();
  if (allowlistRaw) {
    const allowed = parseAllowlist(allowlistRaw);
    if (!allowed.length) throw new AdminConfigError("ADMIN_ALLOWED_EMAILS is empty");
    if (!secret) throw new AdminConfigError("ADMIN_SESSION_SECRET is required");
    if (secret.length < 32) throw new AdminConfigError("ADMIN_SESSION_SECRET must be at least 32 characters");
    const supabaseUrl = String(env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    const apiKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY || env.SUPABASE_SECRET_KEY || "").trim();
    let parsed;
    try { parsed = new URL(supabaseUrl); } catch { parsed = null; }
    if (!parsed || (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname)))) {
      throw new AdminConfigError("SUPABASE_URL is required for staff sign-in");
    }
    if (!apiKey) throw new AdminConfigError("A Supabase API key is required for staff sign-in");
    // Bound to the allowlist: removing someone ends every session.
    const generation = crypto.createHash("sha256").update(`supabase:${allowed.join(",")}`).digest("base64url").slice(0, 16);
    return { mode: "supabase", allowed: new Set(allowed), supabaseUrl, apiKey, secret, generation };
  }
  const passwordHash = String(env.ADMIN_PASSWORD_HASH || "").trim();
  if (!passwordHash || !secret) throw new AdminConfigError("ADMIN_PASSWORD_HASH and ADMIN_SESSION_SECRET are required");
  if (!HASH_RE.test(passwordHash)) throw new AdminConfigError("ADMIN_PASSWORD_HASH has an unknown format");
  if (secret.length < 32) throw new AdminConfigError("ADMIN_SESSION_SECRET must be at least 32 characters");
  const [, n, r, p] = HASH_RE.exec(passwordHash);
  if (+n < 16384 || +n > 1048576 || (+n & (+n - 1)) !== 0 || +r < 8 || +r > 32 || +p < 1 || +p > 4) {
    throw new AdminConfigError("ADMIN_PASSWORD_HASH parameters are out of range");
  }
  // Bound to the password hash: a new password ends every session.
  const generation = crypto.createHash("sha256").update(passwordHash).digest("base64url").slice(0, 16);
  return { mode: "password", passwordHash, secret, generation };
}

// Supabase Auth password grant, server side only. Returns
// { ok: true, email } | { ok: false, reason: "invalid" | "rate_limited" | "unavailable" }.
// The password is sent only to Supabase and never logged. The Supabase
// session is signed out at once (best effort): only the MRKLL cookie is used.
async function verifySupabasePassword(email, password, config, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  if (typeof email !== "string" || typeof password !== "string" || !password || password.length > 200) return { ok: false, reason: "invalid" };
  let response, body = null;
  try {
    response = await fetchImpl(`${config.supabaseUrl}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: config.apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    try { body = await response.json(); } catch { body = null; }
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (response.status === 429) return { ok: false, reason: "rate_limited" };
  if (response.status >= 500) return { ok: false, reason: "unavailable" };
  const user = body && body.user;
  if (response.status !== 200 || !user || typeof user.email !== "string" || !body.access_token) return { ok: false, reason: "invalid" };
  try {
    await fetchImpl(`${config.supabaseUrl}/auth/v1/logout?scope=local`, {
      method: "POST",
      headers: { apikey: config.apiKey, authorization: `Bearer ${body.access_token}` },
      signal: AbortSignal.timeout(2000),
    });
  } catch { /* the Supabase token expires by itself */ }
  return { ok: true, email: user.email.trim().toLowerCase() };
}

function isAllowedAdmin(email, config) {
  return config.mode === "supabase" && typeof email === "string" && config.allowed.has(email.trim().toLowerCase());
}

function scrypt(password, salt, keylen, { N, r, p }) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }, (err, key) =>
      (err ? reject(err) : resolve(key)));
  });
}

async function hashPassword(password, { N = 32768, r = 8, p = 1 } = {}) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(password).normalize("NFC"), salt, 32, { N, r, p });
  return `scrypt:${N}:${r}:${p}:${salt.toString("base64url")}:${key.toString("base64url")}`;
}

async function verifyPassword(password, stored) {
  const m = HASH_RE.exec(String(stored || ""));
  if (!m || typeof password !== "string" || password.length === 0 || password.length > 200) return false;
  const expected = Buffer.from(m[5], "base64url");
  const key = await scrypt(password.normalize("NFC"), Buffer.from(m[4], "base64url"), expected.length,
    { N: +m[1], r: +m[2], p: +m[3] });
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

function sign(payload, secret) {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

function createSessionToken(name, config, nowMs = Date.now()) {
  const iat = Math.floor(nowMs / 1000);
  const payload = Buffer.from(JSON.stringify({ v: 1, n: name, g: config.generation, iat, exp: iat + SESSION_SECONDS }))
    .toString("base64url");
  return `${payload}.${sign(payload, config.secret)}`;
}

// Returns { name, expiresAt } or null. Never throws on bad input.
function verifySessionToken(token, config, nowMs = Date.now()) {
  if (typeof token !== "string" || token.length > 1024) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = Buffer.from(sign(parts[0], config.secret));
  const given = Buffer.from(parts[1]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  let data;
  try {
    data = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const now = Math.floor(nowMs / 1000);
  if (!data || data.v !== 1 || data.g !== config.generation || typeof data.n !== "string") return null;
  if (config.mode === "supabase" ? !isAllowedAdmin(data.n, config) : !NAME_RE.test(data.n)) return null;
  if (!Number.isInteger(data.exp) || data.exp <= now || !Number.isInteger(data.iat) || data.iat > now + 60) return null;
  return { name: data.n, mode: config.mode || "password", expiresAt: new Date(data.exp * 1000).toISOString() };
}

function readCookie(req, name) {
  const header = String((req.headers && req.headers.cookie) || "");
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function readSession(req, config, nowMs = Date.now()) {
  return verifySessionToken(readCookie(req, COOKIE), config, nowMs);
}

function sessionCookie(token) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}`;
}

function clearCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

// Staff name shown in the audit log: letters, digits, spaces and . ' _ -
function parseStaffName(value) {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const name = value.trim().replace(/ +/g, " ");
  return NAME_RE.test(name) ? name : null;
}

// State-changing requests must come from the site itself, with an Origin
// header (browsers always send one on fetch POST/DELETE).
function isSameSiteWrite(req, allowedOrigins) {
  const origin = req.headers && req.headers.origin;
  return typeof origin === "string" && allowedOrigins.has(origin);
}

module.exports = {
  COOKIE,
  SESSION_SECONDS,
  AdminConfigError,
  getAdminConfig,
  parseAllowlist,
  verifySupabasePassword,
  isAllowedAdmin,
  hashPassword,
  verifyPassword,
  createSessionToken,
  verifySessionToken,
  readSession,
  sessionCookie,
  clearCookie,
  parseStaffName,
  isSameSiteWrite,
};
