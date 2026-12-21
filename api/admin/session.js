"use strict";

// /api/admin/session — staff sign-in for the staff area (/admin).
//
//   GET     → 200 { authenticated: false } | { authenticated: true, name, expiresAt, csrfToken, features }
//   POST    { username, password } → 200 { authenticated: true, name, expiresAt, csrfToken, features }
//           + session cookie (HttpOnly) + CSRF cookie
//   DELETE  (header X-CSRF-Token when signed in) → 200 { authenticated: false }:
//           the session is revoked and both cookies are cleared (sign out)
//   features: { crm } — whether the inquiries and clients sections (CRM,
//           migration 14) are part of this deployment (INQUIRY_STORAGE=crm);
//           off in the first public version.
//           { uploadPortal } — whether the website's upload portal for Mix &
//           Master files is on (MIX_UPLOAD_PORTAL=enabled); off: staff send
//           the customer a link for the files on WhatsApp.
//
// 400 INVALID_INPUT  401 INVALID_CREDENTIALS  403 ORIGIN_NOT_ALLOWED | CSRF_FAILED
// 405  413  415  429 RATE_LIMITED (Retry-After)  503 ADMIN_NOT_CONFIGURED
//
// User name and password are checked against ADMIN_USERNAME and
// ADMIN_PASSWORD_HASH (scrypt) on the server only; neither is ever logged.
// The same answer, after at least the same time, is given for a wrong user
// name and a wrong password. Attempts are limited per client and in total
// (best effort per warm instance, see _lib/rate-limit.js).

const crypto = require("crypto");
const { sendJson, sendError, allowMethods, log } = require("../_lib/http");
const { readJsonBody, BodyError } = require("../_lib/body");
const { getSiteConfig, crmEnabled, uploadPortalEnabled } = require("../_lib/config");
const { createRateLimiter } = require("../_lib/rate-limit");
const security = require("../_lib/security");
const auth = require("../_lib/admin-auth");

const MIN_ANSWER_MS = 600;
const features = (env) => ({ crm: crmEnabled(env), uploadPortal: uploadPortalEnabled(env) });

function createSessionHandler({
  env = process.env,
  getSite = () => getSiteConfig(env),
  getConfig = () => auth.getAdminConfig(env),
  now = () => Date.now(),
  // every attempt, per client (hashed IP)
  loginLimiter = createRateLimiter({ limit: 5, windowMs: 15 * 60 * 1000 }),
  // failed attempts from everyone together (slows a distributed guess)
  failureLimiter = createRateLimiter({ limit: 30, windowMs: 15 * 60 * 1000 }),
  salt = crypto.randomBytes(32).toString("hex"),
  minAnswerMs = MIN_ANSWER_MS,
} = {}) {
  const rateLimited = (res, retryAfterSeconds) =>
    sendError(res, 429, "RATE_LIMITED", "Too many attempts. Please wait and try again.", {},
      { "Retry-After": String(retryAfterSeconds) });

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

    const session = auth.readSession(req, config, now());

    if (req.method === "GET") {
      if (!session) return sendJson(res, 200, { authenticated: false });
      return sendJson(res, 200, { ...auth.publicSession(session, config), features: features(env) },
        { "Set-Cookie": auth.csrfCookie(session, config) });
    }

    if (!auth.isSameSiteWrite(req, site.allowedOrigins)) {
      return sendError(res, 403, "ORIGIN_NOT_ALLOWED", "Request not allowed.");
    }

    if (req.method === "DELETE") {
      if (session) {
        const denied = auth.checkWrite(req, session, config, site.allowedOrigins);
        if (denied) return sendError(res, denied.status, denied.code, denied.message);
        auth.revokeSession(session, now());
        log("info", "admin_logout", { staff: session.name });
      }
      return sendJson(res, 200, { authenticated: false }, { "Set-Cookie": auth.clearCookies() });
    }

    // POST: sign in
    // Checked BEFORE the password: while limited, not even the right
    // password is accepted (otherwise a guess could still be confirmed).
    const key = security.hashIp(security.getClientIp(req), salt);
    const limit = loginLimiter.take(key);
    if (!limit.allowed) {
      log("warn", "admin_login_rate_limited", { scope: "client" });
      return rateLimited(res, limit.retryAfterSeconds);
    }
    const overall = failureLimiter.check("all");
    if (!overall.allowed) {
      log("warn", "admin_login_rate_limited", { scope: "all" });
      return rateLimited(res, overall.retryAfterSeconds);
    }

    let body;
    try {
      body = await readJsonBody(req, { maxBytes: 2048 });
    } catch (error) {
      if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
      return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
    }

    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!username || username.length > 100 || !password || password.length > 200) {
      return sendError(res, 400, "INVALID_INPUT", "Enter your username and password.");
    }

    const started = now();
    const valid = await auth.verifyCredentials(username, password, config);
    if (!valid) {
      const wait = Math.max(0, minAnswerMs - (now() - started));
      await new Promise((r) => setTimeout(r, wait));
      failureLimiter.take("all");
      log("warn", "admin_login_failed", {});
      return sendError(res, 401, "INVALID_CREDENTIALS", "Wrong username or password.");
    }

    const token = auth.createSessionToken(config.username, config, now());
    const created = auth.verifySessionToken(token, config, now());
    log("info", "admin_login", { staff: created.name });
    return sendJson(res, 200, { ...auth.publicSession(created, config), features: features(env) }, {
      "Set-Cookie": [auth.sessionCookie(token), auth.csrfCookie(created, config)],
    });
  };
}

module.exports = createSessionHandler();
module.exports.createSessionHandler = createSessionHandler;
