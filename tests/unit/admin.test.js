"use strict";

// Staff area: password hash, signed session cookie, login endpoint and the
// agenda endpoint (with a fake repository; the real SQL is covered by
// supabase/tests/agenda.test.sql and tests/integration/admin.test.js).

const test = require("node:test");
const assert = require("node:assert/strict");
const auth = require("../../api/_lib/admin-auth");
const { createSessionHandler } = require("../../api/admin/session");
const { createAgendaHandler, validateEntry } = require("../../api/admin/agenda");
const { invoke, SITE } = require("../helpers/http");

const PASSWORD = "correct horse battery staple";
const SECRET = "s".repeat(24) + "-unit-test-secret-0123456789";
let HASH;
const env = () => ({ ADMIN_PASSWORD_HASH: HASH, ADMIN_SESSION_SECRET: SECRET });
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
});

test("configuration: both variables required, strong secret, sane scrypt parameters", () => {
  assert.throws(() => auth.getAdminConfig({}), auth.AdminConfigError);
  assert.throws(() => auth.getAdminConfig({ ADMIN_PASSWORD_HASH: HASH }), auth.AdminConfigError);
  assert.throws(() => auth.getAdminConfig({ ADMIN_PASSWORD_HASH: HASH, ADMIN_SESSION_SECRET: "short" }), /32 characters/);
  assert.throws(() => auth.getAdminConfig({ ADMIN_PASSWORD_HASH: "hunter2", ADMIN_SESSION_SECRET: SECRET }), /format/);
  assert.throws(() => auth.getAdminConfig({ ADMIN_PASSWORD_HASH: HASH.replace("16384", "1024"), ADMIN_SESSION_SECRET: SECRET }), /range/);
  const cfg = auth.getAdminConfig(env());
  assert.equal(cfg.secret, SECRET);
  assert.match(cfg.generation, /^[A-Za-z0-9_-]{16}$/);
});

// ---------------- session token ----------------

test("session token: signed, expires after 12 hours, bound to the password", async () => {
  const cfg = auth.getAdminConfig(env());
  const t0 = Date.parse("2026-12-12T10:00:00Z");
  const token = auth.createSessionToken("Carlo", cfg, t0);
  assert.deepEqual(auth.verifySessionToken(token, cfg, t0 + 1000), { name: "Carlo", mode: "password", expiresAt: "2026-12-12T22:00:00.000Z" });
  assert.equal(auth.verifySessionToken(token, cfg, t0 + 12 * 3600 * 1000), null, "expired");
  const [payload, sig] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url")), n: "Mallory" })).toString("base64url");
  assert.equal(auth.verifySessionToken(`${forged}.${sig}`, cfg, t0), null, "payload changed");
  assert.equal(auth.verifySessionToken(`${payload}.${sig.slice(0, -2)}AA`, cfg, t0), null, "signature changed");
  assert.equal(auth.verifySessionToken(token, { ...cfg, secret: SECRET + "x" }, t0), null, "other secret");
  const newHash = await auth.hashPassword("another password!", { N: 16384 });
  assert.equal(auth.verifySessionToken(token, auth.getAdminConfig({ ...env(), ADMIN_PASSWORD_HASH: newHash }), t0), null,
    "new password ends every session");
  for (const bad of [undefined, "", ".", "a.b.c", "x".repeat(2000), `${payload}.`]) {
    assert.equal(auth.verifySessionToken(bad, cfg, t0), null);
  }
});

test("cookie: __Host- prefix, HttpOnly, Secure, SameSite=Strict, Path=/", () => {
  const c = auth.sessionCookie("abc.def");
  assert.match(c, /^__Host-mrkll_admin=abc\.def; /);
  for (const attr of ["Path=/", "HttpOnly", "Secure", "SameSite=Strict", "Max-Age=43200"]) assert.ok(c.includes(attr), attr);
  assert.ok(!/Domain=/i.test(c), "no Domain (host-only)");
  assert.match(auth.clearCookie(), /^__Host-mrkll_admin=; .*Max-Age=0/);
});

test("staff names are short plain text", () => {
  assert.equal(auth.parseStaffName("  Carlo   M. "), "Carlo M.");
  assert.equal(auth.parseStaffName("José-Luis O'Neil"), "José-Luis O'Neil");
  for (const bad of ["", " ", "<script>", "a".repeat(41), "x\ny", 42, null]) assert.equal(auth.parseStaffName(bad), null);
});

// ---------------- /api/admin/session ----------------

function sessionHandler(extra = {}) {
  return createSessionHandler({ env: env(), getSite: site, ...extra });
}
const login = (h, body, { origin = SITE, ip = "203.0.113.50" } = {}) =>
  invoke(h, { method: "POST", headers: { "content-type": "application/json", origin, "x-real-ip": ip }, body });
const cookieOf = (r) => String(r.headers["set-cookie"] || "").split(";")[0];

test("session endpoint is off without configuration", async () => {
  const logs = captureLogs();
  try {
    const h = createSessionHandler({ env: {}, getSite: site });
    const r = await invoke(h, { method: "GET" });
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, "ADMIN_NOT_CONFIGURED");
  } finally {
    logs.restore();
  }
});

test("login: right password sets the session cookie; wrong one does not", async () => {
  const logs = captureLogs();
  try {
    const h = sessionHandler();
    const bad = await login(h, { name: "Carlo", password: "wrong password" });
    assert.equal(bad.status, 401);
    assert.equal(bad.json.error.code, "INVALID_CREDENTIALS");
    assert.equal(bad.headers["set-cookie"], undefined);

    const ok = await login(h, { name: "Carlo", password: PASSWORD });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.authenticated, true);
    assert.equal(ok.json.name, "Carlo");
    assert.match(ok.headers["set-cookie"], /^__Host-mrkll_admin=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Strict/);
    assert.equal(ok.headers["cache-control"], "no-store");
    assert.equal(ok.headers["x-robots-tag"], "noindex, nofollow");

    const status = await invoke(h, { method: "GET", headers: { cookie: `other=1; ${cookieOf(ok)}` } });
    assert.deepEqual({ a: status.json.authenticated, n: status.json.name }, { a: true, n: "Carlo" });
    assert.equal((await invoke(h, { method: "GET" })).json.authenticated, false);

    const out = await invoke(h, { method: "DELETE", headers: { origin: SITE } });
    assert.equal(out.json.authenticated, false);
    assert.match(out.headers["set-cookie"], /Max-Age=0/);

    assert.ok(!logs.lines.join("\n").includes(PASSWORD), "password never logged");
    assert.ok(!logs.lines.join("\n").includes("wrong password"), "attempts never logged");
  } finally {
    logs.restore();
  }
});

test("login: other origins and missing origin refused; input validated", async () => {
  const h = sessionHandler();
  assert.equal((await login(h, { name: "Carlo", password: PASSWORD }, { origin: "https://evil.example" })).status, 403);
  const noOrigin = await invoke(h, { method: "POST", headers: { "content-type": "application/json" }, body: { name: "Carlo", password: PASSWORD } });
  assert.equal(noOrigin.status, 403);
  assert.equal((await invoke(h, { method: "DELETE" })).status, 403);
  assert.equal((await login(h, { name: "", password: PASSWORD })).status, 400);
  assert.equal((await login(h, { name: "Carlo" })).status, 400);
  const form = await invoke(h, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: SITE }, body: "name=a" });
  assert.equal(form.status, 415);
  assert.equal((await invoke(h, { method: "PUT" })).status, 405);
});

test("login: attempts are rate limited per client", async () => {
  const logs = captureLogs();
  try {
    const h = sessionHandler();
    for (let i = 0; i < 5; i++) assert.equal((await login(h, { name: "X", password: "nope nope" }, { ip: "198.51.100.9" })).status, 401);
    const blocked = await login(h, { name: "X", password: PASSWORD }, { ip: "198.51.100.9" });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers["retry-after"]) > 0);
    assert.equal((await login(h, { name: "Y", password: PASSWORD }, { ip: "198.51.100.10" })).status, 200, "other clients unaffected");
  } finally {
    logs.restore();
  }
});

// ---------------- /api/admin/agenda ----------------

async function sessionCookie(name = "Carlo") {
  const logs = captureLogs();
  try {
    return cookieOf(await login(sessionHandler(), { name, password: PASSWORD }, { ip: `192.0.2.${Math.floor(Math.random() * 200)}` }));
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
  assert.equal(r.json.staff, "Carlo");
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
  const r = await post(agendaHandler(repo), { ...ENTRY, actor: "Somebody else", priceCents: 15000 }, await sessionCookie("Marta"));
  assert.equal(r.status, 200);
  assert.equal(r.json.saved.reference, "MRK-1234ABCD");
  const saved = repo.calls.find((c) => c[0] === "save")[1];
  assert.equal(saved.actor, "Marta");
  assert.equal(saved.priceCents, 15000);
  assert.equal(saved.id, null);
});

test("agenda: writes need the site origin and a valid form", async () => {
  const repo = fakeRepo();
  const h = agendaHandler(repo);
  const cookie = await sessionCookie();
  assert.equal((await post(h, ENTRY, cookie, "https://evil.example")).status, 403);
  assert.equal((await invoke(h, { method: "POST", headers: { "content-type": "application/json", cookie }, body: ENTRY })).status, 403);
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
  const r = await post(agendaHandler(repo), { action: "cancel", entryType: "blackout", id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed" }, await sessionCookie("Marta"));
  assert.equal(r.status, 200);
  assert.deepEqual(repo.calls.find((c) => c[0] === "cancel"), ["cancel", "blackout", "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", "Marta"]);
});
