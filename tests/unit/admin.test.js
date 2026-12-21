"use strict";

// Staff area: user name + password (scrypt hash) checked on the server,
// signed session cookie with expiry, CSRF token, sign-out with revocation,
// rate limits, and the agenda endpoint (with a fake repository; the real
// SQL is covered by supabase/tests/agenda.test.sql and
// tests/integration/admin.test.js). Test-only password, never a real one.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const auth = require("../../api/_lib/admin-auth");
const { createSessionHandler } = require("../../api/admin/session");
const { createAgendaHandler, validateEntry } = require("../../api/admin/agenda");
const { invoke, SITE } = require("../helpers/http");
const { cookiesFrom } = require("../helpers/staff");

const PASSWORD = "correct horse battery staple";
const SECRET = "s".repeat(24) + "-unit-test-secret-0123456789";
let HASH;
const env = () => ({ ADMIN_USERNAME: "admin", ADMIN_PASSWORD_HASH: HASH, ADMIN_SESSION_SECRET: SECRET });
const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });

test.before(async () => {
  HASH = await auth.hashPassword(PASSWORD, { N: 16384 });
});

function captureLogs() {
  const lines = [];
  const log = console.log;
  const err = console.error;
  console.log = (l) => lines.push(String(l));
  console.error = (l) => lines.push(String(l));
  return { lines, restore() { console.log = log; console.error = err; } };
}

// ---------------- password + configuration ----------------

test("password hash: scrypt, salted, verifiable; never the password itself", async () => {
  assert.match(HASH, /^scrypt:16384:8:1:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{43}$/);
  assert.ok(!HASH.includes(PASSWORD));
  assert.notEqual(await auth.hashPassword(PASSWORD, { N: 16384 }), HASH, "random salt");
  assert.equal(await auth.verifyPassword(PASSWORD, HASH), true);
  for (const wrong of ["", "Correct horse battery staple", PASSWORD + " ", "x".repeat(201)]) {
    assert.equal(await auth.verifyPassword(wrong, HASH), false, JSON.stringify(wrong.slice(0, 20)));
  }
  assert.equal(await auth.verifyPassword(PASSWORD, "plain-text-password"), false);
  assert.equal(await auth.verifyPassword(undefined, HASH), false);
  // a plain SHA-256 of the password is not an accepted format
  const sha = crypto.createHash("sha256").update(PASSWORD).digest("hex");
  assert.throws(() => auth.getAdminConfig({ ...env(), ADMIN_PASSWORD_HASH: sha }), /format/);
});

test("new hashes use scrypt N=2^17, r=8, p=1 (OWASP minimum)", () => {
  assert.deepEqual(auth.DEFAULT_COST, { N: 131072, r: 8, p: 1 });
});

test("configuration: user name, password hash and secret all required and checked", () => {
  assert.throws(() => auth.getAdminConfig({}), auth.AdminConfigError);
  assert.throws(() => auth.getAdminConfig({ ADMIN_PASSWORD_HASH: HASH, ADMIN_SESSION_SECRET: SECRET }), /ADMIN_USERNAME/);
  assert.throws(() => auth.getAdminConfig({ ADMIN_USERNAME: "admin", ADMIN_PASSWORD_HASH: HASH }), auth.AdminConfigError);
  assert.throws(() => auth.getAdminConfig({ ...env(), ADMIN_SESSION_SECRET: "short" }), /32 characters/);
  assert.throws(() => auth.getAdminConfig({ ...env(), ADMIN_SESSION_SECRET: HASH }), /must not be the password hash/);
  assert.throws(() => auth.getAdminConfig({ ...env(), ADMIN_PASSWORD_HASH: "hunter2" }), /format/);
  assert.throws(() => auth.getAdminConfig({ ...env(), ADMIN_PASSWORD_HASH: HASH.replace("16384", "1024") }), /range/);
  for (const bad of ["ad", "ad min", "admin<", "a".repeat(41), "admin@mrkll.com"]) {
    assert.throws(() => auth.getAdminConfig({ ...env(), ADMIN_USERNAME: bad }), /ADMIN_USERNAME/, bad);
  }
  const cfg = auth.getAdminConfig({ ...env(), ADMIN_ALLOWED_EMAILS: "someone@example.org" });
  assert.equal(cfg.username, "admin");
  assert.equal(cfg.mode, "password", "the old e-mail allowlist has no effect any more");
  assert.equal(cfg.secret, SECRET);
  assert.match(cfg.generation, /^[A-Za-z0-9_-]{16}$/);
});

test("credentials: right user name AND right password; the hash is computed for a wrong user name too", async () => {
  const cfg = auth.getAdminConfig(env());
  assert.equal(await auth.verifyCredentials("admin", PASSWORD, cfg), true);
  assert.equal(await auth.verifyCredentials("admin", "wrong", cfg), false);
  for (const user of ["Admin", "ADMIN", "admin ", "root", "", "admin@mrkll.com"]) {
    assert.equal(await auth.verifyCredentials(user, PASSWORD, cfg), false, JSON.stringify(user));
  }
  assert.equal(await auth.verifyCredentials(undefined, PASSWORD, cfg), false);
  assert.equal(await auth.verifyCredentials("admin", undefined, cfg), false);
  // timing: a wrong user name costs one scrypt like a wrong password
  const time = async (u, p) => { const t = process.hrtime.bigint(); await auth.verifyCredentials(u, p, cfg); return Number(process.hrtime.bigint() - t) / 1e6; };
  const wrongUser = await time("root", PASSWORD);
  const wrongPass = await time("admin", "nope");
  assert.ok(wrongUser > wrongPass / 4, `wrong user name ${wrongUser.toFixed(1)} ms vs wrong password ${wrongPass.toFixed(1)} ms`);
});

// ---------------- session token ----------------

test("session token: signed, random id, expires after 8 hours, bound to user name and password", async () => {
  const cfg = auth.getAdminConfig(env());
  const t0 = Date.parse("2026-12-12T10:00:00Z");
  const token = auth.createSessionToken("admin", cfg, t0);
  const s = auth.verifySessionToken(token, cfg, t0 + 1000);
  assert.deepEqual({ name: s.name, expiresAt: s.expiresAt }, { name: "admin", expiresAt: "2026-12-12T18:00:00.000Z" });
  assert.match(s.sid, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(auth.verifySessionToken(auth.createSessionToken("admin", cfg, t0), cfg, t0).sid, s.sid, "every sign-in gets its own id");
  assert.ok(auth.verifySessionToken(token, cfg, t0 + 8 * 3600 * 1000 - 1000), "valid until the end");
  assert.equal(auth.verifySessionToken(token, cfg, t0 + 8 * 3600 * 1000), null, "expired");
  const [payload, sig] = token.split(".");
  const edit = (patch) => Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url")), ...patch })).toString("base64url");
  assert.equal(auth.verifySessionToken(`${edit({ n: "root" })}.${sig}`, cfg, t0), null, "payload changed");
  assert.equal(auth.verifySessionToken(`${edit({ exp: 9999999999 })}.${sig}`, cfg, t0), null, "expiry changed");
  // Always a different first character (a fixed "AA" ending was sometimes the real one).
  assert.equal(auth.verifySessionToken(`${payload}.${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`, cfg, t0), null, "signature changed");
  assert.equal(auth.verifySessionToken(token, { ...cfg, secret: SECRET + "x" }, t0), null, "other secret");
  // a token signed correctly but for another user name, or living too long
  const forged = (data) => { const p = Buffer.from(JSON.stringify(data)).toString("base64url"); return `${p}.${crypto.createHmac("sha256", SECRET).update(p).digest("base64url")}`; };
  const base = { v: 2, n: "admin", sid: "A".repeat(22), g: cfg.generation, iat: t0 / 1000, exp: t0 / 1000 + 3600 };
  assert.ok(auth.verifySessionToken(forged(base), cfg, t0), "control");
  assert.equal(auth.verifySessionToken(forged({ ...base, n: "root" }), cfg, t0), null, "other user name");
  assert.equal(auth.verifySessionToken(forged({ ...base, exp: base.iat + 9 * 3600 }), cfg, t0), null, "longer than 8 hours");
  assert.equal(auth.verifySessionToken(forged({ ...base, v: 1 }), cfg, t0), null, "sessions of the old sign-in");
  assert.equal(auth.verifySessionToken(forged({ ...base, sid: "x" }), cfg, t0), null, "bad id");
  const newHash = await auth.hashPassword("another password!", { N: 16384 });
  assert.equal(auth.verifySessionToken(token, auth.getAdminConfig({ ...env(), ADMIN_PASSWORD_HASH: newHash }), t0), null,
    "new password ends every session");
  assert.equal(auth.verifySessionToken(token, auth.getAdminConfig({ ...env(), ADMIN_USERNAME: "studio" }), t0), null,
    "new user name ends every session");
  for (const bad of [undefined, "", ".", "a.b.c", "x".repeat(2000), `${payload}.`]) {
    assert.equal(auth.verifySessionToken(bad, cfg, t0), null);
  }
});

test("cookies: session __Host-, HttpOnly, Secure, SameSite=Strict; CSRF cookie readable by the page only", () => {
  const cfg = auth.getAdminConfig(env());
  const c = auth.sessionCookie("abc.def");
  assert.match(c, /^__Host-mrkll_admin=abc\.def; /);
  for (const attr of ["Path=/", "HttpOnly", "Secure", "SameSite=Strict", "Max-Age=28800"]) assert.ok(c.includes(attr), attr);
  assert.ok(!/Domain=/i.test(c), "no Domain (host-only)");
  const s = auth.verifySessionToken(auth.createSessionToken("admin", cfg), cfg);
  const k = auth.csrfCookie(s, cfg);
  assert.match(k, /^__Host-mrkll_csrf=[A-Za-z0-9_-]{43}; /);
  for (const attr of ["Path=/", "Secure", "SameSite=Strict", "Max-Age=28800"]) assert.ok(k.includes(attr), attr);
  assert.ok(!k.includes("HttpOnly") && !/Domain=/i.test(k));
  const [a, b] = auth.clearCookies();
  assert.match(a, /^__Host-mrkll_admin=; .*HttpOnly.*Max-Age=0/);
  assert.match(b, /^__Host-mrkll_csrf=; .*Max-Age=0/);
});

test("CSRF token: bound to one session, compared in constant time", () => {
  const cfg = auth.getAdminConfig(env());
  const s1 = auth.verifySessionToken(auth.createSessionToken("admin", cfg), cfg);
  const s2 = auth.verifySessionToken(auth.createSessionToken("admin", cfg), cfg);
  const t1 = auth.csrfToken(s1, cfg);
  assert.notEqual(t1, auth.csrfToken(s2, cfg));
  assert.equal(auth.hasValidCsrf({ headers: { "x-csrf-token": t1 } }, s1, cfg), true);
  assert.equal(auth.hasValidCsrf({ headers: { "x-csrf-token": t1 } }, s2, cfg), false, "another session's token");
  for (const bad of [undefined, "", t1.slice(1), t1 + "x", "x".repeat(500)]) {
    assert.equal(auth.hasValidCsrf({ headers: { "x-csrf-token": bad } }, s1, cfg), false);
  }
  assert.equal(auth.hasValidCsrf({ headers: { "x-csrf-token": t1 } }, null, cfg), false);
});

// ---------------- /api/admin/session ----------------

function sessionHandler(extra = {}) {
  return createSessionHandler({ env: env(), getSite: site, minAnswerMs: 0, ...extra });
}
const login = (h, body, { origin = SITE, ip = "203.0.113.50" } = {}) =>
  invoke(h, { method: "POST", headers: { "content-type": "application/json", origin, "x-real-ip": ip }, body });
const ADMIN = { username: "admin", password: PASSWORD };
let ipCounter = 0;
const freshIp = () => `192.0.2.${(ipCounter++ % 250) + 1}`;

test("session endpoint is off without configuration", async () => {
  const logs = captureLogs();
  try {
    const h = createSessionHandler({ env: {}, getSite: site });
    const r = await invoke(h, { method: "GET" });
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, "ADMIN_NOT_CONFIGURED");
    assert.ok(!logs.lines.join("\n").includes(SECRET));
  } finally {
    logs.restore();
  }
});

test("login: right user name and password set the session and CSRF cookies; Supabase is never called", async () => {
  const logs = captureLogs();
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error("no network call expected"); };
  try {
    const h = sessionHandler();
    const ok = await login(h, ADMIN);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.authenticated, true);
    assert.equal(ok.json.name, "admin");
    assert.match(ok.json.csrfToken, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(ok.json.sid, undefined, "the session id stays in the cookie");
    const [sessionSet, csrfSet] = ok.headers["set-cookie"];
    assert.match(sessionSet, /^__Host-mrkll_admin=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Strict/);
    assert.equal(csrfSet.split(";")[0], `__Host-mrkll_csrf=${ok.json.csrfToken}`);
    assert.equal(ok.headers["cache-control"], "no-store");
    assert.equal(ok.headers["x-robots-tag"], "noindex, nofollow");

    const cookie = cookiesFrom(ok);
    const status = await invoke(h, { method: "GET", headers: { cookie: `other=1; ${cookie}` } });
    assert.deepEqual({ a: status.json.authenticated, n: status.json.name, c: status.json.csrfToken }, { a: true, n: "admin", c: ok.json.csrfToken });
    const anonymous = await invoke(h, { method: "GET" });
    assert.deepEqual(anonymous.json, { authenticated: false });
    assert.ok(!logs.lines.join("\n").includes(PASSWORD), "password never logged");
  } finally {
    global.fetch = realFetch;
    logs.restore();
  }
});

test("login: wrong password, other user names and e-mail addresses get the same generic answer", async () => {
  const logs = captureLogs();
  try {
    const h = sessionHandler();
    const answers = [];
    for (const body of [
      { username: "admin", password: "wrong password" },
      { username: "Admin", password: PASSWORD },
      { username: "root", password: PASSWORD },
      { username: "admin@mrkll.com", password: PASSWORD },
      { username: " admin2", password: PASSWORD },
    ]) {
      const r = await login(h, body, { ip: freshIp() });
      assert.equal(r.status, 401, JSON.stringify(body));
      assert.equal(r.headers["set-cookie"], undefined);
      answers.push(JSON.stringify(r.json));
    }
    assert.equal(new Set(answers).size, 1, "no hint which part was wrong");
    assert.deepEqual(JSON.parse(answers[0]), { error: { code: "INVALID_CREDENTIALS", message: "Wrong username or password." } });
    const all = logs.lines.join("\n");
    assert.doesNotMatch(all, /wrong password|root|admin@mrkll|Admin"/, "attempts never logged");
    // the old forms are not accepted
    assert.equal((await login(h, { name: "admin", password: PASSWORD }, { ip: freshIp() })).status, 400);
    assert.equal((await login(h, { email: "admin@mrkll.com", password: PASSWORD }, { ip: freshIp() })).status, 400);
  } finally {
    logs.restore();
  }
});

test("login: a failed attempt takes at least the minimum answer time", async () => {
  const logs = captureLogs();
  try {
    const h = sessionHandler({ minAnswerMs: 250 });
    for (const body of [{ username: "root", password: "x" }, { username: "admin", password: "x" }]) {
      const t = Date.now();
      assert.equal((await login(h, body, { ip: freshIp() })).status, 401);
      assert.ok(Date.now() - t >= 240, JSON.stringify(body));
    }
  } finally {
    logs.restore();
  }
});

test("login: other origins and missing origin refused; input validated", async () => {
  const h = sessionHandler();
  assert.equal((await login(h, ADMIN, { origin: "https://evil.example" })).status, 403);
  const noOrigin = await invoke(h, { method: "POST", headers: { "content-type": "application/json" }, body: ADMIN });
  assert.equal(noOrigin.status, 403);
  assert.equal((await invoke(h, { method: "DELETE" })).status, 403);
  assert.equal((await login(h, { username: "", password: PASSWORD }, { ip: freshIp() })).status, 400);
  assert.equal((await login(h, { username: "admin" }, { ip: freshIp() })).status, 400);
  assert.equal((await login(h, { username: "admin", password: "x".repeat(201) }, { ip: freshIp() })).status, 400);
  const form = await invoke(h, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: SITE }, body: "username=admin" });
  assert.equal(form.status, 415);
  assert.equal((await invoke(h, { method: "PUT" })).status, 405);
});

test("login: attempts are rate limited per client; while limited even the right password is refused", async () => {
  const logs = captureLogs();
  try {
    const h = sessionHandler();
    for (let i = 0; i < 5; i++) assert.equal((await login(h, { username: "admin", password: "nope nope" }, { ip: "198.51.100.9" })).status, 401);
    const blocked = await login(h, ADMIN, { ip: "198.51.100.9" });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error.code, "RATE_LIMITED");
    assert.equal(blocked.headers["set-cookie"], undefined);
    assert.ok(Number(blocked.headers["retry-after"]) > 0);
    assert.equal((await login(h, ADMIN, { ip: "198.51.100.10" })).status, 200, "other clients unaffected");
  } finally {
    logs.restore();
  }
});

test("login: failures from many clients together are limited too", async () => {
  const logs = captureLogs();
  try {
    let t = Date.parse("2027-01-01T10:00:00Z");
    const { createRateLimiter } = require("../../api/_lib/rate-limit");
    const failureLimiter = createRateLimiter({ limit: 3, windowMs: 15 * 60 * 1000, now: () => t });
    const h = sessionHandler({ failureLimiter, now: () => t });
    for (let i = 0; i < 3; i++) assert.equal((await login(h, { username: "admin", password: "guess" + i }, { ip: `198.51.100.${20 + i}` })).status, 401);
    const blocked = await login(h, ADMIN, { ip: "198.51.100.30" });
    assert.equal(blocked.status, 429, "the right password is not confirmed while limited");
    t += 15 * 60 * 1000 + 1;
    assert.equal((await login(h, ADMIN, { ip: "198.51.100.31" })).status, 200, "allowed again after the window");
  } finally {
    logs.restore();
  }
});

test("logout: needs the CSRF token, revokes the session and clears both cookies", async () => {
  const logs = captureLogs();
  try {
    const h = sessionHandler();
    const ok = await login(h, ADMIN, { ip: freshIp() });
    const cookie = cookiesFrom(ok);
    const forged = await invoke(h, { method: "DELETE", headers: { origin: SITE, cookie, "x-csrf-token": "" } });
    assert.equal(forged.status, 403);
    assert.equal(forged.json.error.code, "CSRF_FAILED");
    assert.equal((await invoke(h, { method: "GET", headers: { cookie } })).json.authenticated, true, "still signed in");

    const out = await invoke(h, { method: "DELETE", headers: { origin: SITE, cookie } });
    assert.equal(out.status, 200);
    assert.equal(out.json.authenticated, false);
    assert.equal(out.headers["set-cookie"].length, 2);
    for (const c of out.headers["set-cookie"]) assert.match(c, /Max-Age=0/);
    // the same cookie sent again (copied before sign-out) is refused
    assert.equal((await invoke(h, { method: "GET", headers: { cookie } })).json.authenticated, false);
    const agenda = createAgendaHandler({ env: env(), getSite: site, getRepository: () => fakeRepo() });
    assert.equal((await invoke(agenda, { method: "GET", query: { from: "2027-01-01", to: "2027-01-31" }, headers: { cookie } })).status, 401);
    // signing out without a session just clears the cookies
    assert.equal((await invoke(h, { method: "DELETE", headers: { origin: SITE } })).status, 200);
  } finally {
    logs.restore();
  }
});

test("session expiry: after 8 hours the session endpoint and the agenda say signed out", async () => {
  const logs = captureLogs();
  try {
    let t = Date.parse("2027-01-04T09:00:00Z");
    const h = sessionHandler({ now: () => t });
    const agenda = createAgendaHandler({ env: env(), getSite: site, getRepository: () => fakeRepo(), now: () => t });
    const cookie = cookiesFrom(await login(h, ADMIN, { ip: freshIp() }));
    const list = () => invoke(agenda, { method: "GET", query: { from: "2027-01-01", to: "2027-01-31" }, headers: { cookie } });
    assert.equal((await list()).status, 200);
    t += 8 * 3600 * 1000 - 60 * 1000;
    assert.equal((await list()).status, 200, "one minute before the end");
    t += 60 * 1000;
    assert.equal((await list()).status, 401);
    assert.equal((await invoke(h, { method: "GET", headers: { cookie } })).json.authenticated, false);
  } finally {
    logs.restore();
  }
});

// ---------------- /api/admin/agenda ----------------

async function sessionCookie() {
  const logs = captureLogs();
  try {
    return cookiesFrom(await login(sessionHandler(), ADMIN, { ip: freshIp() }));
  } finally {
    logs.restore();
  }
}

function fakeRepo(overrides = {}) {
  const calls = [];
  return {
    calls,
    async getSettings() { return { timezone: "Europe/Madrid" }; },
    async adminListAgenda(from, to) {
      calls.push(["list", from, to]);
      return [{ entry_type: "booking", id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", kind: "rental", editable: true, status: "confirmed",
        reference: "MRK-1234ABCD", start_local: "2027-01-05 10:00", end_local: "2027-01-05 13:00", blocked_until_local: "2027-01-05 13:30",
        title: "Nova Band", customer_email: "nova@example.com", customer_phone: null, note: null, price_cents: 15000 }];
    },
    async adminRecentAudit(limit) {
      calls.push(["audit", limit]);
      return [{ at_local: "2026-12-12 10:00", actor: "Carlo", action: "create", entity: "booking", summary: { kind: "rental" } }];
    },
    async adminSaveEntry(e) {
      calls.push(["save", e]);
      return { entry_type: "booking", id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", reference: "MRK-1234ABCD", start_local: "2027-01-05 10:00", end_local: "2027-01-05 13:00" };
    },
    async adminCancelEntry(type, id, actor) {
      calls.push(["cancel", type, id, actor]);
      return { entry_type: type, id, reference: null };
    },
    ...overrides,
  };
}

const agendaHandler = (repo) => createAgendaHandler({ env: env(), getSite: site, getRepository: () => repo });
const post = (h, body, cookie, origin = SITE) =>
  invoke(h, { method: "POST", headers: { "content-type": "application/json", origin, ...(cookie ? { cookie } : {}) }, body });
const ENTRY = { action: "create", kind: "rental", startDate: "2027-01-05", startTime: "10:00", endDate: "2027-01-05", endTime: "13:00", title: "Nova Band" };

test("agenda: nothing without a valid session", async () => {
  const repo = fakeRepo();
  const h = agendaHandler(repo);
  assert.equal((await invoke(h, { method: "GET", query: { from: "2027-01-01", to: "2027-01-31" } })).status, 401);
  assert.equal((await post(h, ENTRY)).status, 401);
  assert.equal((await post(h, ENTRY, "__Host-mrkll_admin=forged.token")).status, 401);
  assert.deepEqual(repo.calls, [], "the database is never reached");
});

test("agenda: list for a period, with the staff name and recent changes", async () => {
  const repo = fakeRepo();
  const r = await invoke(agendaHandler(repo), { method: "GET", query: { from: "2027-01-01", to: "2027-01-31" }, headers: { cookie: await sessionCookie() } });
  assert.equal(r.status, 200);
  assert.equal(r.json.staff, "admin");
  assert.equal(r.json.timezone, "Europe/Madrid");
  assert.deepEqual(r.json.entries[0], {
    entryType: "booking", id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", kind: "rental", editable: true, status: "confirmed",
    reference: "MRK-1234ABCD", start: "2027-01-05 10:00", end: "2027-01-05 13:00", blockedUntil: "2027-01-05 13:30",
    title: "Nova Band", email: "nova@example.com", phone: null, note: null, priceCents: 15000,
  });
  assert.equal(r.json.audit[0].actor, "Carlo");
  assert.equal(r.headers["cache-control"], "no-store");
  assert.deepEqual(repo.calls[0], ["list", "2027-01-01", "2027-01-31"]);
});

test("agenda: period validated (max. 62 days, real dates)", async () => {
  const h = agendaHandler(fakeRepo());
  const cookie = await sessionCookie();
  for (const query of [{}, { from: "2027-01-01" }, { from: "2027-02-30", to: "2027-03-01" }, { from: "2027-03-01", to: "2027-02-01" },
    { from: "2027-01-01", to: "2027-03-15" }, { from: ["2027-01-01"], to: "2027-01-02" }]) {
    assert.equal((await invoke(h, { method: "GET", query, headers: { cookie } })).status, 400, JSON.stringify(query));
  }
});

test("agenda: create uses the session name for the audit, never a name from the body", async () => {
  const repo = fakeRepo();
  const r = await post(agendaHandler(repo), { ...ENTRY, actor: "Somebody else", priceCents: 15000 }, await sessionCookie());
  assert.equal(r.status, 200);
  assert.equal(r.json.saved.reference, "MRK-1234ABCD");
  const saved = repo.calls.find((c) => c[0] === "save")[1];
  assert.equal(saved.actor, "admin");
  assert.equal(saved.priceCents, 15000);
  assert.equal(saved.id, null);
});

test("agenda: writes need the site origin, the session's CSRF token and a valid form", async () => {
  const repo = fakeRepo();
  const h = agendaHandler(repo);
  const cookie = await sessionCookie();
  const other = await sessionCookie();
  assert.equal((await post(h, ENTRY, cookie, "https://evil.example")).status, 403);
  assert.equal((await invoke(h, { method: "POST", headers: { "content-type": "application/json", cookie }, body: ENTRY })).status, 403);
  const csrfOf = (c) => /__Host-mrkll_csrf=([^;]+)/.exec(c)[1];
  for (const token of ["", "forged", csrfOf(other)]) {
    const r = await invoke(h, { method: "POST", headers: { "content-type": "application/json", origin: SITE, cookie, "x-csrf-token": token }, body: ENTRY });
    assert.equal(r.status, 403, JSON.stringify(token));
    assert.equal(r.json.error.code, "CSRF_FAILED");
  }
  // the CSRF cookie alone (without the session cookie) is nothing
  assert.equal((await post(h, ENTRY, `__Host-mrkll_csrf=${csrfOf(cookie)}`)).status, 401);
  assert.equal(repo.calls.length, 0, "nothing reached the database");
  const bad = [
    { ...ENTRY, kind: "party" }, { ...ENTRY, startDate: "2027-13-01" }, { ...ENTRY, endTime: "24:00" }, { ...ENTRY, startTime: "9:00" },
    { ...ENTRY, title: "x".repeat(121) }, { ...ENTRY, priceCents: -5 }, { ...ENTRY, priceCents: 12.5 }, { ...ENTRY, id: "not-a-uuid" },
    { ...ENTRY, id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed" }, { ...ENTRY, action: "update" }, { ...ENTRY, action: "drop" },
    { action: "cancel", entryType: "table", id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed" }, { action: "cancel", entryType: "booking", id: "1" },
  ];
  for (const body of bad) assert.equal((await post(h, body, cookie)).status, 400, JSON.stringify(body));
  assert.equal(repo.calls.filter((c) => c[0] !== "list").length, 0, "nothing reached the database");
  assert.deepEqual(validateEntry({ ...ENTRY, note: "  hi " }).data.note, "hi");
});

test("agenda: conflicts and business errors come back clearly, with what is in the way", async () => {
  const conflict = Object.assign(new Error("AGENDA_CONFLICT"), { code: "P0001", detail: "Overlaps recording session MRK-AAAA1111 (2027-01-05 10:00 – 14:30, cleaning buffer included)." });
  const h = agendaHandler(fakeRepo({ async adminSaveEntry() { throw conflict; } }));
  const cookie = await sessionCookie();
  const r = await post(h, ENTRY, cookie);
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, "AGENDA_CONFLICT");
  assert.match(r.json.error.message, /Nothing was changed/);
  assert.match(r.json.error.detail, /recording session MRK-AAAA1111/);
  for (const [code, status] of [["AGENDA_NOT_EDITABLE", 409], ["AGENDA_NOT_FOUND", 404], ["AGENDA_IN_PAST", 400], ["AGENDA_TOO_LONG", 400], ["AGENDA_INVALID_TIME", 400]]) {
    const e = Object.assign(new Error(code), { code: "P0001" });
    const x = await post(agendaHandler(fakeRepo({ async adminSaveEntry() { throw e; } })), ENTRY, cookie);
    assert.equal(x.status, status, code);
    assert.equal(x.json.error.code, code);
  }
  const logs = captureLogs();
  try {
    const boom = Object.assign(new Error("connection refused at db.internal:5432 password=hunter2"), { code: "ECONNREFUSED" });
    const y = await post(agendaHandler(fakeRepo({ async adminSaveEntry() { throw boom; } })), ENTRY, cookie);
    assert.equal(y.status, 503);
    assert.doesNotMatch(y.body, /hunter2|db\.internal|5432/);
  } finally {
    logs.restore();
  }
});

test("agenda: cancel passes the entry and the staff name", async () => {
  const repo = fakeRepo();
  const r = await post(agendaHandler(repo), { action: "cancel", entryType: "blackout", id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed" }, await sessionCookie());
  assert.equal(r.status, 200);
  assert.deepEqual(repo.calls.find((c) => c[0] === "cancel"), ["cancel", "blackout", "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", "admin"]);
});

// ---------------- every staff endpoint ----------------

test("every staff endpoint: 401 without a session, 403 for a change without the CSRF token; the database is never reached", async () => {
  const { createAdminOrdersHandler } = require("../../api/admin/orders");
  const { createDrivePocHandler } = require("../../api/admin/drive-poc");
  const touched = [];
  const repo = new Proxy({}, { get: (_, name) => async () => { touched.push(String(name)); return []; } });
  const e = { ...env(), DRIVE_POC_ENABLED: "1" };
  const endpoints = {
    agenda: createAgendaHandler({ env: e, getSite: site, getRepository: () => repo }),
    orders: createAdminOrdersHandler({ env: e, getSite: site, getRepository: () => repo }),
    drivePoc: createDrivePocHandler({ env: e, getSite: site, getDrive: () => { touched.push("drive"); return {}; } }),
  };
  const reads = [
    ["agenda", { from: "2027-01-01", to: "2027-01-31" }], ["agenda", { view: "requests" }], ["agenda", { view: "inquiries" }],
    ["agenda", { view: "clients" }], ["agenda", { view: "settings" }], ["agenda", { view: "overview" }], ["orders", {}],
  ];
  const writes = [
    ["agenda", { action: "inquiry_status", id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", status: "approved" }],
    ["agenda", { action: "client_erase", id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", confirm: "ERASE" }],
    ["agenda", { action: "request_status", id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", status: "declined" }],
    ["agenda", ENTRY], ["orders", { action: "archive", id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed" }], ["drivePoc", { action: "start" }],
  ];
  const logs = captureLogs();
  try {
    for (const [name, query] of reads) {
      const r = await invoke(endpoints[name], { method: "GET", query });
      assert.equal(r.status, 401, `${name} ${JSON.stringify(query)}`);
      assert.equal(r.json.error.code, "NOT_AUTHENTICATED");
    }
    for (const [name, body] of writes) {
      const r = await invoke(endpoints[name], { method: "POST", headers: { "content-type": "application/json", origin: SITE }, body });
      assert.equal(r.status, 401, `${name} ${body.action}`);
    }
    const cookie = await sessionCookie();
    for (const [name, body] of writes) {
      const r = await invoke(endpoints[name], { method: "POST", headers: { "content-type": "application/json", origin: SITE, cookie, "x-csrf-token": "" }, body });
      assert.equal(r.status, 403, `${name} ${body.action} without CSRF`);
      assert.equal(r.json.error.code, "CSRF_FAILED");
    }
    assert.deepEqual(touched, []);
  } finally {
    logs.restore();
  }
});

test("CRM off by default: the session says so, every inquiry/client view and action answers 404 CRM_DISABLED, settings stay", async () => {
  const cookie = await sessionCookie();
  const h = sessionHandler();
  assert.deepEqual((await invoke(h, { method: "GET", headers: { cookie } })).json.features, { crm: false, uploadPortal: false });
  assert.deepEqual((await login(h, ADMIN, { ip: freshIp() })).json.features, { crm: false, uploadPortal: false });
  const on = sessionHandler({ env: { ...env(), INQUIRY_STORAGE: "crm" } });
  assert.deepEqual((await invoke(on, { method: "GET", headers: { cookie } })).json.features, { crm: true, uploadPortal: false });

  const repo = fakeRepo();
  const agenda = agendaHandler(repo);
  for (const query of [{ view: "inquiries" }, { view: "clients" }, { inquiry: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed" }, { client: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed" }]) {
    const r = await invoke(agenda, { method: "GET", query, headers: { cookie } });
    assert.equal(r.status, 404, JSON.stringify(query));
    assert.equal(r.json.error.code, "CRM_DISABLED");
  }
  const csrf = auth.csrfToken(auth.readSession({ headers: { cookie } }, auth.getAdminConfig(env()), Date.now()), auth.getAdminConfig(env()));
  for (const action of ["inquiry_status", "note", "inquiry_email_retry", "client_update", "client_erase"]) {
    const r = await invoke(agenda, { method: "POST", headers: { "content-type": "application/json", origin: SITE, cookie, "x-csrf-token": csrf }, body: { action, id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed" } });
    assert.equal(r.status, 404, action);
    assert.equal(r.json.error.code, "CRM_DISABLED");
  }
  assert.deepEqual(repo.calls, [], "the database is never reached");
  const settings = await invoke(agenda, { method: "GET", query: { view: "settings" }, headers: { cookie } });
  assert.equal(settings.status, 200);
  assert.match(settings.json.settings.inquiries, /E-mailed to the studio inbox only \(CRM off, nothing stored\)/);
});
