"use strict";

// Staff authentication for /api/admin/* and the staff area (/admin).
//
// One staff account, checked only on the server. Three server variables
// (Vercel → Settings → Environment Variables, never in the code or the page):
//
//   ADMIN_USERNAME        the user name typed at /admin (e.g. "admin")
//   ADMIN_PASSWORD_HASH   scrypt hash of the password, made LOCALLY with
//                         `node scripts/admin-password.js` — never the password
//   ADMIN_SESSION_SECRET  ≥ 32 random characters, signs sessions and CSRF tokens
//
// Supabase is not used to sign staff in (it stays the database only), there
// is no registration and no password reset page.
//
// After sign-in the browser gets two cookies:
// * __Host-mrkll_admin — the session: HttpOnly (no JavaScript access),
//   Secure, SameSite=Strict, Path=/, 8 hours, HMAC-SHA256 signed. It carries
//   the user name (written in the audit log), a random session id and the
//   expiry.
// * __Host-mrkll_csrf — the CSRF token of that session (HMAC of the session
//   id). Readable by the staff pages, which send it back in the
//   X-CSRF-Token header of every change. Other sites can neither read it nor
//   send it; changes also need an Origin header of the site itself.
//
// Signing out revokes the session id and clears both cookies. Changing the
// user name, the password hash or the secret ends every session at once
// (after the redeploy that applies the new variable).
// Without a complete configuration the staff area is off (503 ADMIN_NOT_CONFIGURED).

const crypto = require("crypto");

const COOKIE = "__Host-mrkll_admin";
const CSRF_COOKIE = "__Host-mrkll_csrf";
const CSRF_HEADER = "x-csrf-token";
const SESSION_SECONDS = 8 * 60 * 60;
const TOKEN_VERSION = 2;
const HASH_RE = /^scrypt:(\d+):(\d+):(\d+):([A-Za-z0-9_-]{16,}):([A-Za-z0-9_-]{43,})$/;
const USERNAME_RE = /^[A-Za-z0-9._-]{3,40}$/;
const SID_RE = /^[A-Za-z0-9_-]{22}$/;
// scrypt cost used for new hashes: N = 2^17, r = 8, p = 1 (128 MiB,
// the OWASP minimum for scrypt).
const DEFAULT_COST = { N: 131072, r: 8, p: 1 };

class AdminConfigError extends Error {}

function getAdminConfig(env = process.env) {
  const username = String(env.ADMIN_USERNAME || "").trim();
  const passwordHash = String(env.ADMIN_PASSWORD_HASH || "").trim();
  const secret = String(env.ADMIN_SESSION_SECRET || "");
  if (!username || !passwordHash || !secret) {
    throw new AdminConfigError("ADMIN_USERNAME, ADMIN_PASSWORD_HASH and ADMIN_SESSION_SECRET are required");
  }
  if (!USERNAME_RE.test(username)) throw new AdminConfigError("ADMIN_USERNAME must be 3-40 letters, digits, . _ or -");
  if (!HASH_RE.test(passwordHash)) throw new AdminConfigError("ADMIN_PASSWORD_HASH has an unknown format");
  if (secret.length < 32) throw new AdminConfigError("ADMIN_SESSION_SECRET must be at least 32 characters");
  if (secret === passwordHash) throw new AdminConfigError("ADMIN_SESSION_SECRET must not be the password hash");
  const [, n, r, p] = HASH_RE.exec(passwordHash);
  if (+n < 16384 || +n > 1048576 || (+n & (+n - 1)) !== 0 || +r < 8 || +r > 32 || +p < 1 || +p > 4) {
    throw new AdminConfigError("ADMIN_PASSWORD_HASH parameters are out of range");
  }
  // Bound to the account: a new user name or password ends every session.
  const generation = crypto.createHash("sha256").update(`v${TOKEN_VERSION}\n${username}\n${passwordHash}`)
    .digest("base64url").slice(0, 16);
  return { mode: "password", username, passwordHash, secret, generation };
}

function scrypt(password, salt, keylen, { N, r, p }) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }, (err, key) =>
      (err ? reject(err) : resolve(key)));
  });
}

async function hashPassword(password, { N = DEFAULT_COST.N, r = DEFAULT_COST.r, p = DEFAULT_COST.p } = {}) {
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

// Constant-time comparison of two strings of any length.
function sameText(a, b, secret) {
  const ha = crypto.createHmac("sha256", secret).update(String(a)).digest();
  const hb = crypto.createHmac("sha256", secret).update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Checks user name AND password. The password hash is always computed, also
// for a wrong user name, so the answer time does not reveal which was wrong.
async function verifyCredentials(username, password, config) {
  if (typeof username !== "string" || typeof password !== "string") return false;
  let passwordOk = false;
  try {
    passwordOk = await verifyPassword(password, config.passwordHash);
  } catch {
    passwordOk = false;
  }
  const userOk = sameText(username, config.username, config.secret);
  return userOk && passwordOk;
}

function sign(payload, secret) {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

// ---------- revocation (sign-out) ----------
// Revoked session ids, kept until they would have expired anyway. In
// memory: one Vercel instance only. The cookie is also cleared in the
// browser, and changing ADMIN_SESSION_SECRET ends every session everywhere.
const revoked = new Map(); // sid -> exp (seconds)
const MAX_REVOKED = 10000;

function revokeSession(session, nowMs = Date.now()) {
  if (!session || !SID_RE.test(String(session.sid || ""))) return;
  const now = Math.floor(nowMs / 1000);
  if (revoked.size >= MAX_REVOKED) {
    for (const [sid, exp] of revoked) if (exp <= now) revoked.delete(sid);
    while (revoked.size >= MAX_REVOKED) revoked.delete(revoked.keys().next().value);
  }
  revoked.set(session.sid, session.exp || now + SESSION_SECONDS);
}

function isRevoked(sid) {
  return revoked.has(sid);
}

// ---------- session tokens ----------
function createSessionToken(name, config, nowMs = Date.now()) {
  const iat = Math.floor(nowMs / 1000);
  const sid = crypto.randomBytes(16).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ v: TOKEN_VERSION, n: name, sid, g: config.generation, iat, exp: iat + SESSION_SECONDS }))
    .toString("base64url");
  return `${payload}.${sign(payload, config.secret)}`;
}

// Returns { name, mode, expiresAt, sid, exp } or null. Never throws on bad input.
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
  if (!data || data.v !== TOKEN_VERSION || data.g !== config.generation) return null;
  if (typeof data.n !== "string" || data.n !== config.username) return null;
  if (typeof data.sid !== "string" || !SID_RE.test(data.sid) || isRevoked(data.sid)) return null;
  if (!Number.isInteger(data.exp) || data.exp <= now || !Number.isInteger(data.iat) || data.iat > now + 60) return null;
  if (data.exp - data.iat > SESSION_SECONDS) return null;
  return { name: data.n, mode: "password", expiresAt: new Date(data.exp * 1000).toISOString(), sid: data.sid, exp: data.exp };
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

// ---------- CSRF ----------
function csrfToken(session, config) {
  return crypto.createHmac("sha256", config.secret).update(`csrf\n${session.sid}`).digest("base64url");
}

function hasValidCsrf(req, session, config) {
  if (!session) return false;
  const given = String((req.headers && req.headers[CSRF_HEADER]) || "");
  if (!given || given.length > 128) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(csrfToken(session, config));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// State-changing requests must come from the site itself, with an Origin
// header (browsers always send one on fetch POST/DELETE).
function isSameSiteWrite(req, allowedOrigins) {
  const origin = req.headers && req.headers.origin;
  return typeof origin === "string" && allowedOrigins.has(origin);
}

// For every change made with a staff session: the Origin of the site AND the
// CSRF token of that session. Returns null when allowed, else the error.
function checkWrite(req, session, config, allowedOrigins) {
  if (!isSameSiteWrite(req, allowedOrigins)) return { status: 403, code: "ORIGIN_NOT_ALLOWED", message: "Request not allowed." };
  if (!hasValidCsrf(req, session, config)) {
    return { status: 403, code: "CSRF_FAILED", message: "This page is out of date. Reload it and try again." };
  }
  return null;
}

// ---------- cookies ----------
function sessionCookie(token) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}`;
}

function csrfCookie(session, config) {
  return `${CSRF_COOKIE}=${csrfToken(session, config)}; Path=/; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}`;
}

function clearCookies() {
  return [
    `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
    `${CSRF_COOKIE}=; Path=/; Secure; SameSite=Strict; Max-Age=0`,
  ];
}

// What the browser may know about a session (never the session id).
function publicSession(session, config) {
  return { authenticated: true, name: session.name, expiresAt: session.expiresAt, csrfToken: csrfToken(session, config) };
}

module.exports = {
  COOKIE,
  CSRF_COOKIE,
  CSRF_HEADER,
  SESSION_SECONDS,
  DEFAULT_COST,
  AdminConfigError,
  getAdminConfig,
  hashPassword,
  verifyPassword,
  verifyCredentials,
  createSessionToken,
  verifySessionToken,
  readSession,
  revokeSession,
  csrfToken,
  hasValidCsrf,
  isSameSiteWrite,
  checkWrite,
  sessionCookie,
  csrfCookie,
  clearCookies,
  publicSession,
};
