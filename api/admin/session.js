"use strict";

// /api/admin/session — staff sign-in for the staff area (/admin).
//
//   GET     → 200 { authenticated: false, mode } | { authenticated: true, name, mode, expiresAt }
//   POST    Supabase Auth mode: { email, password }; studio password mode: { name, password }
//           → 200 { authenticated: true, name, mode, expiresAt } + session cookie
//   DELETE  → 200 { authenticated: false } + cookie cleared (sign out)
//   mode: "supabase" | "password" (api/_lib/admin-auth.js)
//
// 400 INVALID_INPUT  401 INVALID_CREDENTIALS  403 ORIGIN_NOT_ALLOWED
// 405  413  415  429 RATE_LIMITED (Retry-After)  503 ADMIN_NOT_CONFIGURED | AUTH_UNAVAILABLE
//
// The password is checked by Supabase Auth (then the e-mail must be on
// ADMIN_ALLOWED_EMAILS) or against ADMIN_PASSWORD_HASH (scrypt); it is never
// logged. The same answer is given for a wrong password and for a valid
// account without staff access (no account discovery). Failed attempts are
// limited per client (best effort per warm instance, see _lib/rate-limit.js)
// and always take at least the same time.

const crypto = require("crypto");
const { sendJson, sendError, allowMethods, log } = require("../_lib/http");
const { readJsonBody, BodyError } = require("../_lib/body");
const { getSiteConfig } = require("../_lib/config");
const { createRateLimiter } = require("../_lib/rate-limit");
const security = require("../_lib/security");
const auth = require("../_lib/admin-auth");

function createSessionHandler({
  env = process.env,
  getSite = () => getSiteConfig(env),
  getConfig = () => auth.getAdminConfig(env),
  now = () => Date.now(),
  loginLimiter = createRateLimiter({ limit: 5, windowMs: 15 * 60 * 1000 }),
  salt = crypto.randomBytes(32).toString("hex"),
  fetchImpl = (...args) => fetch(...args),
} = {}) {
  return async function adminSession(req, res) {
    if (!allowMethods(req, res, ["GET", "POST", "DELETE"])) return;
    res.setHeader("X-Robots-Tag", "noindex, nofollow");

    let config, site;
    try {
      config = getConfig();
      site = getSite();
    } catch (error) {
      log("warn", "admin_not_configured", { message: error && error.message });
      return sendError(res, 503, "ADMIN_NOT_CONFIGURED", "The staff area is not enabled on this deployment.");
    }

    if (req.method === "GET") {
      const session = auth.readSession(req, config, now());
      return sendJson(res, 200, session ? { authenticated: true, ...session } : { authenticated: false, mode: config.mode });
    }

    if (!auth.isSameSiteWrite(req, site.allowedOrigins)) {
      return sendError(res, 403, "ORIGIN_NOT_ALLOWED", "Request not allowed.");
    }

    if (req.method === "DELETE") {
      return sendJson(res, 200, { authenticated: false }, { "Set-Cookie": auth.clearCookie() });
    }

    const key = security.hashIp(security.getClientIp(req), salt);
    const limit = loginLimiter.take(key);
    if (!limit.allowed) {
      log("warn", "admin_login_rate_limited", {});
      return sendError(res, 429, "RATE_LIMITED", "Too many attempts. Please wait and try again.", {},
        { "Retry-After": String(limit.retryAfterSeconds) });
    }

    let body;
    try {
      body = await readJsonBody(req, { maxBytes: 2048 });
    } catch (error) {
      if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
      return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
    }

    const started = now();
    const slow = async () => {
      // same response time whatever failed
      const wait = Math.max(0, 400 - (now() - started));
      await new Promise((r) => setTimeout(r, wait));
    };
    let name;
    if (config.mode === "supabase") {
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!email || email.length > 254 || /[\s<>]/.test(email) || !email.includes("@") || typeof body.password !== "string" || !body.password) {
        return sendError(res, 400, "INVALID_INPUT", "Enter your e-mail and password.");
      }
      const result = await auth.verifySupabasePassword(email, body.password, config, { fetchImpl });
      if (!result.ok && result.reason !== "invalid") {
        log("warn", "admin_login_auth_unavailable", { reason: result.reason });
        return sendError(res, 503, "AUTH_UNAVAILABLE", "Sign-in is temporarily unavailable. Please try again in a few minutes.");
      }
      if (!result.ok || !auth.isAllowedAdmin(result.email, config)) {
        await slow();
        log("warn", result.ok ? "admin_login_not_authorised" : "admin_login_failed", {});
        return sendError(res, 401, "INVALID_CREDENTIALS", "Wrong e-mail or password, or this account has no staff access.");
      }
      name = result.email;
    } else {
      name = auth.parseStaffName(body.name);
      if (!name || typeof body.password !== "string" || !body.password) {
        return sendError(res, 400, "INVALID_INPUT", "Enter your name and the studio password.");
      }
      let valid = false;
      try {
        valid = await auth.verifyPassword(body.password, config.passwordHash);
      } catch {
        valid = false;
      }
      if (!valid) {
        await slow();
        log("warn", "admin_login_failed", {});
        return sendError(res, 401, "INVALID_CREDENTIALS", "Wrong password.");
      }
    }

    const token = auth.createSessionToken(name, config, now());
    const session = auth.verifySessionToken(token, config, now());
    log("info", "admin_login", { staff: name });
    return sendJson(res, 200, { authenticated: true, ...session }, { "Set-Cookie": auth.sessionCookie(token) });
  };
}

module.exports = createSessionHandler();
module.exports.createSessionHandler = createSessionHandler;
