"use strict";

// Staff (technician) authentication for /api/admin/*.
//
// * One studio password, stored ONLY as a scrypt hash in the server
//   environment variable ADMIN_PASSWORD_HASH (generate it locally with
//   `node scripts/admin-password.js`; the password itself is never stored
//   or sent anywhere else).
// * After login the browser gets a signed, short-lived session cookie:
//   __Host-mrkll_admin — HttpOnly (no JavaScript access), Secure, SameSite=
//   Strict (never sent by other sites), Path=/, 12 hours. It is signed with
//   ADMIN_SESSION_SECRET (HMAC-SHA256, ≥ 32 characters) and carries the
//   staff name used in the audit log. Changing the password or the secret
//   invalidates every session.
// * Without both variables the staff area is off (503 ADMIN_NOT_CONFIGURED).

const crypto = require("crypto");

const COOKIE = "__Host-mrkll_admin";
const SESSION_SECONDS = 12 * 60 * 60;
const HASH_RE = /^scrypt:(\d+):(\d+):(\d+):([A-Za-z0-9_-]{16,}):([A-Za-z0-9_-]{43,})$/;
const NAME_RE = /^[\p{L}\p{N} .'_-]{1,40}$/u;

class AdminConfigError extends Error {}

function getAdminConfig(env = process.env) {
  const passwordHash = String(env.ADMIN_PASSWORD_HASH || "").trim();
  const secret = String(env.ADMIN_SESSION_SECRET || "");
  if (!passwordHash || !secret) throw new AdminConfigError("ADMIN_PASSWORD_HASH and ADMIN_SESSION_SECRET are required");
  if (!HASH_RE.test(passwordHash)) throw new AdminConfigError("ADMIN_PASSWORD_HASH has an unknown format");
  if (secret.length < 32) throw new AdminConfigError("ADMIN_SESSION_SECRET must be at least 32 characters");
  const [, n, r, p] = HASH_RE.exec(passwordHash);
  if (+n < 16384 || +n > 1048576 || (+n & (+n - 1)) !== 0 || +r < 8 || +r > 32 || +p < 1 || +p > 4) {
    throw new AdminConfigError("ADMIN_PASSWORD_HASH parameters are out of range");
  }
  // Bound to the password hash: a new password ends every session.
  const generation = crypto.createHash("sha256").update(passwordHash).digest("base64url").slice(0, 16);
  return { passwordHash, secret, generation };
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
  if (!data || data.v !== 1 || data.g !== config.generation || typeof data.n !== "string" || !NAME_RE.test(data.n)) return null;
  if (!Number.isInteger(data.exp) || data.exp <= now || !Number.isInteger(data.iat) || data.iat > now + 60) return null;
  return { name: data.n, expiresAt: new Date(data.exp * 1000).toISOString() };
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
