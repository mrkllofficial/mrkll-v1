"use strict";

// /api/admin/session — staff login for the technician agenda.
//
//   GET     → 200 { authenticated: false } | { authenticated: true, name, expiresAt }
//   POST    { name, password } → 200 { authenticated: true, name, expiresAt } + session cookie
//   DELETE  → 200 { authenticated: false } + cookie cleared
//
// 400 INVALID_INPUT  401 INVALID_CREDENTIALS  403 ORIGIN_NOT_ALLOWED
// 405  413  415  429 RATE_LIMITED (Retry-After)  503 ADMIN_NOT_CONFIGURED
//
// The password is checked against ADMIN_PASSWORD_HASH (scrypt) and never
// logged. Failed attempts are limited per client (best effort per warm
// instance, see _lib/rate-limit.js) and always take the same time.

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
      return sendJson(res, 200, session ? { authenticated: true, ...session } : { authenticated: false });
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

    const name = auth.parseStaffName(body.name);
    if (!name || typeof body.password !== "string" || !body.password) {
      return sendError(res, 400, "INVALID_INPUT", "Enter your name and the studio password.");
    }

    const started = now();
    let valid = false;
    try {
      valid = await auth.verifyPassword(body.password, config.passwordHash);
    } catch {
      valid = false;
    }
    if (!valid) {
      // same response time whatever failed
      const wait = Math.max(0, 400 - (now() - started));
      await new Promise((r) => setTimeout(r, wait));
      log("warn", "admin_login_failed", {});
      return sendError(res, 401, "INVALID_CREDENTIALS", "Wrong password.");
    }

    const token = auth.createSessionToken(name, config, now());
    const session = auth.verifySessionToken(token, config, now());
    log("info", "admin_login", { staff: name });
    return sendJson(res, 200, { authenticated: true, ...session }, { "Set-Cookie": auth.sessionCookie(token) });
  };
}

module.exports = createSessionHandler();
module.exports.createSessionHandler = createSessionHandler;
