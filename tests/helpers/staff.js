"use strict";

// The staff account for tests: ADMIN_USERNAME + a scrypt hash of a
// test-only password (cheap cost N=16384) + a session secret, and a
// ready-made signed-in cookie (session + CSRF cookies, as the browser holds
// them after /api/admin/session). Never a real password.

const auth = require("../../api/_lib/admin-auth");

const USERNAME = "admin";

async function staffEnv(password = "test-only staff password", { secret = "t".repeat(24) + "-test-session-secret-0123", username = USERNAME } = {}) {
  return {
    ADMIN_USERNAME: username,
    ADMIN_PASSWORD_HASH: await auth.hashPassword(password, { N: 16384 }),
    ADMIN_SESSION_SECRET: secret,
  };
}

// "Cookie" header of a signed-in staff browser.
function staffCookie(env, nowMs = Date.now()) {
  const config = auth.getAdminConfig(env);
  const token = auth.createSessionToken(config.username, config, nowMs);
  const session = auth.verifySessionToken(token, config, nowMs);
  return `${auth.COOKIE}=${token}; ${auth.CSRF_COOKIE}=${auth.csrfToken(session, config)}`;
}

// Cookies of a Set-Cookie answer, as the browser would send them back.
function cookiesFrom(response) {
  const set = response.headers["set-cookie"];
  return (Array.isArray(set) ? set : set ? [set] : []).map((c) => c.split(";")[0]).filter((c) => !/=$/.test(c)).join("; ");
}

module.exports = { USERNAME, staffEnv, staffCookie, cookiesFrom };
