"use strict";

// Staff sign-in with Supabase Auth (ADMIN_ALLOWED_EMAILS set): e-mail and
// password checked by Supabase Auth on the server, then the explicit
// allowlist. Supabase Auth is SIMULATED here (fetch stub): this proves our
// side of the exchange, not that a real Supabase project is configured.

const test = require("node:test");
const assert = require("node:assert/strict");
const auth = require("../../api/_lib/admin-auth");
const { createSessionHandler } = require("../../api/admin/session");
const { createAgendaHandler } = require("../../api/admin/agenda");
const { invoke, SITE } = require("../helpers/http");

const SECRET = "z".repeat(40);
const SUPA = "https://project-ref.supabase.co";
const ENV = {
  ADMIN_ALLOWED_EMAILS: "Carlo@Example.org, staff@example.org",
  ADMIN_SESSION_SECRET: SECRET,
  SUPABASE_URL: SUPA,
  SUPABASE_SECRET_KEY: "sb_secret_unit_test_key",
};
const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });

// Fake Supabase Auth: users { email: password }.
function fakeSupabase(users, { status = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes("/auth/v1/logout")) return new Response(null, { status: 204 });
    if (status) return new Response(JSON.stringify({ msg: "x" }), { status });
    const { email, password } = JSON.parse(init.body);
    if (users[email] && users[email] === password) {
      return new Response(JSON.stringify({ access_token: "jwt-token", refresh_token: "r", user: { id: "u1", email } }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "invalid_grant", error_code: "invalid_credentials" }), { status: 400 });
  };
  return { calls, fetchImpl };
}

const login = (h, body) => invoke(h, { method: "POST", headers: { origin: SITE, "content-type": "application/json" }, body });
const cookieOf = (r) => String(r.headers["set-cookie"]).split(";")[0];

test("configuration: allowlist switches to Supabase Auth; URL, key and secret required", () => {
  const cfg = auth.getAdminConfig(ENV);
  assert.equal(cfg.mode, "supabase");
  assert.deepEqual([...cfg.allowed], ["carlo@example.org", "staff@example.org"]);
  assert.equal(cfg.apiKey, "sb_secret_unit_test_key");
  assert.equal(auth.getAdminConfig({ ...ENV, SUPABASE_PUBLISHABLE_KEY: "sb_publishable_x" }).apiKey, "sb_publishable_x", "publishable key preferred");
  assert.throws(() => auth.getAdminConfig({ ...ENV, ADMIN_SESSION_SECRET: "" }), /SESSION_SECRET/);
  assert.throws(() => auth.getAdminConfig({ ...ENV, ADMIN_SESSION_SECRET: "short" }), /32 characters/);
  assert.throws(() => auth.getAdminConfig({ ...ENV, SUPABASE_URL: "" }), /SUPABASE_URL/);
  assert.throws(() => auth.getAdminConfig({ ...ENV, SUPABASE_URL: "http://example.org" }), /SUPABASE_URL/);
  assert.throws(() => auth.getAdminConfig({ ...ENV, SUPABASE_SECRET_KEY: "" }), /API key/);
  assert.throws(() => auth.getAdminConfig({ ...ENV, ADMIN_ALLOWED_EMAILS: "not an address" }), /invalid e-mail/);
  // A password hash alone is not enough once the allowlist is set (no shared password).
  assert.equal(auth.getAdminConfig({ ...ENV, ADMIN_PASSWORD_HASH: "scrypt:16384:8:1:aaaaaaaaaaaaaaaaaaaaaa:" + "b".repeat(43) }).mode, "supabase");
});

test("sign-in: valid Supabase account on the allowlist gets the session cookie", async () => {
  const supa = fakeSupabase({ "carlo@example.org": "right password" });
  const h = createSessionHandler({ env: ENV, getSite: site, fetchImpl: supa.fetchImpl });
  const ok = await login(h, { email: " Carlo@Example.org ", password: "right password" });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.authenticated, true);
  assert.equal(ok.json.name, "carlo@example.org");
  assert.equal(ok.json.mode, "supabase");
  assert.match(ok.headers["set-cookie"], /^__Host-mrkll_admin=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200$/);
  assert.ok(!JSON.stringify(ok.json).includes("jwt-token"), "no Supabase token reaches the browser");
  assert.ok(!String(ok.headers["set-cookie"]).includes("jwt-token"));
  // the request to Supabase: password grant with the API key, on the server
  assert.equal(supa.calls[0].url, `${SUPA}/auth/v1/token?grant_type=password`);
  assert.equal(supa.calls[0].init.headers.apikey, "sb_secret_unit_test_key");
  assert.ok(supa.calls.some((c) => c.url.startsWith(`${SUPA}/auth/v1/logout`)), "Supabase session closed at once");

  const status = await invoke(h, { method: "GET", headers: { cookie: cookieOf(ok) } });
  assert.deepEqual({ a: status.json.authenticated, n: status.json.name, m: status.json.mode }, { a: true, n: "carlo@example.org", m: "supabase" });
  const anon = await invoke(h, { method: "GET" });
  assert.deepEqual(anon.json, { authenticated: false, mode: "supabase" });
});

test("sign-in: wrong password and valid accounts without staff access get the same refusal", async () => {
  const supa = fakeSupabase({ "carlo@example.org": "right password", "fan@example.org": "fan password" });
  const lines = [];
  const restore = [console.log, console.error];
  console.log = (l) => lines.push(String(l));
  console.error = (l) => lines.push(String(l));
  try {
    const h = createSessionHandler({ env: ENV, getSite: site, fetchImpl: supa.fetchImpl });
    const wrong = await login(h, { email: "carlo@example.org", password: "wrong password" });
    const outsider = await login(h, { email: "fan@example.org", password: "fan password" });
    for (const r of [wrong, outsider]) {
      assert.equal(r.status, 401);
      assert.equal(r.json.error.code, "INVALID_CREDENTIALS");
      assert.equal(r.headers["set-cookie"], undefined);
    }
    assert.equal(wrong.json.error.message, outsider.json.error.message, "no account discovery");
    const all = lines.join("\n");
    assert.ok(!all.includes("wrong password") && !all.includes("fan password") && !all.includes("right password"), "passwords never logged");
  } finally {
    [console.log, console.error] = restore;
  }
});

test("sign-in: Supabase down or rate limiting is reported as unavailable, never as signed in", async () => {
  for (const status of [500, 503, 429]) {
    const supa = fakeSupabase({}, { status });
    const h = createSessionHandler({ env: ENV, getSite: site, fetchImpl: supa.fetchImpl });
    const r = await login(h, { email: "carlo@example.org", password: "x" });
    assert.equal(r.status, 503, String(status));
    assert.equal(r.json.error.code, "AUTH_UNAVAILABLE");
    assert.equal(r.headers["set-cookie"], undefined);
  }
  const h = createSessionHandler({ env: ENV, getSite: site, fetchImpl: async () => { throw new Error("network"); } });
  assert.equal((await login(h, { email: "carlo@example.org", password: "x" })).json.error.code, "AUTH_UNAVAILABLE");
});

test("sign-in: input checked, other origins refused, the studio password form is not accepted", async () => {
  const supa = fakeSupabase({ "carlo@example.org": "right password" });
  const h = createSessionHandler({ env: ENV, getSite: site, fetchImpl: supa.fetchImpl });
  assert.equal((await login(h, { name: "Carlo", password: "right password" })).json.error.code, "INVALID_INPUT");
  assert.equal((await login(h, { email: "carlo@example.org" })).json.error.code, "INVALID_INPUT");
  assert.equal((await login(h, { email: "<script>@x", password: "p" })).json.error.code, "INVALID_INPUT");
  const foreign = await invoke(h, { method: "POST", headers: { origin: "https://evil.example" }, body: { email: "carlo@example.org", password: "right password" } });
  assert.equal(foreign.status, 403);
  assert.equal(supa.calls.length, 0, "Supabase never called for refused requests");
});

test("session: removed from the allowlist = signed out; a forged e-mail is refused", async () => {
  const cfg = auth.getAdminConfig(ENV);
  const t0 = Date.now();
  const token = auth.createSessionToken("carlo@example.org", cfg, t0);
  assert.equal(auth.verifySessionToken(token, cfg, t0 + 1000).name, "carlo@example.org");
  const shorter = auth.getAdminConfig({ ...ENV, ADMIN_ALLOWED_EMAILS: "staff@example.org" });
  assert.equal(auth.verifySessionToken(token, shorter, t0 + 1000), null, "no longer on the list");
  const outsider = auth.createSessionToken("fan@example.org", cfg, t0);
  assert.equal(auth.verifySessionToken(outsider, cfg, t0 + 1000), null, "not on the list");
  const passwordCfg = { mode: "password", secret: SECRET, generation: cfg.generation };
  assert.equal(auth.verifySessionToken(auth.createSessionToken("Carlo", passwordCfg, t0), cfg, t0 + 1000), null, "a studio-password session is not valid in Supabase mode");
});

test("protected API: the agenda refuses requests without a valid staff session", async () => {
  const repository = { adminListAgenda: async () => [], adminRecentAudit: async () => [], getSettings: async () => ({ timezone: "Europe/Madrid" }) };
  const agenda = createAgendaHandler({ env: ENV, getSite: site, getRepository: () => repository });
  const q = { from: "2027-01-01", to: "2027-01-31" };
  assert.equal((await invoke(agenda, { method: "GET", query: q })).status, 401);
  const cfg = auth.getAdminConfig(ENV);
  const outsider = auth.createSessionToken("fan@example.org", cfg);
  assert.equal((await invoke(agenda, { method: "GET", query: q, headers: { cookie: `__Host-mrkll_admin=${outsider}` } })).status, 401);
  const staff = auth.createSessionToken("staff@example.org", cfg);
  const ok = await invoke(agenda, { method: "GET", query: q, headers: { cookie: `__Host-mrkll_admin=${staff}` } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.staff, "staff@example.org");
});
