"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHealthHandler } = require("../../api/health");
const { invoke } = require("../helpers/http");

const GOOD_ENV = {
  VERCEL_ENV: "preview",
  SUPABASE_URL: "https://abcdefgh.supabase.co",
  SUPABASE_SECRET_KEY: "sb_secret_0123456789abcdef",
  SITE_URL: "https://mrkll-v1-git-branch.vercel.app",
  STRIPE_SECRET_KEY: "sk_test_0123456789abcdef",
  STRIPE_WEBHOOK_SECRET: "whsec_0123456789abcdef",
  BREVO_API_KEY: "xkeysib-0123456789abcdef",
  BOOKING_IP_SALT: "x".repeat(40),
};
const SECRETS = [GOOD_ENV.SUPABASE_SECRET_KEY, GOOD_ENV.STRIPE_SECRET_KEY, GOOD_ENV.STRIPE_WEBHOOK_SECRET,
  GOOD_ENV.BREVO_API_KEY, GOOD_ENV.BOOKING_IP_SALT, "abcdefgh.supabase.co"];

function repo(overrides = {}) {
  return {
    async getSettings() { return { timezone: "Europe/Madrid", max_advance_days: 90, min_notice_hours: 24 }; },
    async getPackage(id) { return { id }; },
    ...overrides,
  };
}

test("health: 404 in Production", async () => {
  const r = await invoke(createHealthHandler({ env: { ...GOOD_ENV, VERCEL_ENV: "production" }, getRepository: () => repo() }), {});
  assert.equal(r.status, 404);
});

test("health: everything configured → ready, and no value is ever returned", async () => {
  const r = await invoke(createHealthHandler({ env: GOOD_ENV, getRepository: () => repo() }), {});
  assert.equal(r.status, 200);
  assert.equal(r.json.environment, "preview");
  assert.equal(r.json.ready, true);
  assert.equal(r.json.checks.stripe.mode, "test");
  assert.equal(r.json.checks.site.host, "mrkll-v1-git-branch.vercel.app");
  assert.deepEqual(r.json.checks.database.packages, ["starter", "pro", "legend"]);
  assert.equal(r.headers["cache-control"], "no-store");
  for (const secret of SECRETS) assert.ok(!r.body.includes(secret), "value leaked");
});

test("health: missing variables are named, database not attempted", async () => {
  let called = false;
  const env = { VERCEL_ENV: "preview", SITE_URL: GOOD_ENV.SITE_URL };
  const r = await invoke(createHealthHandler({ env, getRepository: () => { called = true; return repo(); } }), {});
  assert.equal(r.json.ready, false);
  assert.equal(r.json.checks.supabase.ok, false);
  assert.equal(r.json.checks.supabase.detail, "Missing environment variable SUPABASE_URL");
  assert.deepEqual(r.json.checks.supabase.variables, ["SUPABASE_URL", "SUPABASE_SECRET_KEY"]);
  assert.equal(r.json.checks.site.ok, true);
  assert.equal(r.json.checks.stripe.detail, "Missing environment variable STRIPE_SECRET_KEY");
  assert.deepEqual(r.json.checks.database, { ok: false, reason: "not_configured" });
  assert.equal(called, false);
});

test("health: the public site is ready with Supabase alone — no Brevo, Stripe, SITE_URL or salt", async () => {
  const env = { VERCEL_ENV: "preview", SUPABASE_URL: GOOD_ENV.SUPABASE_URL, SUPABASE_SECRET_KEY: GOOD_ENV.SUPABASE_SECRET_KEY };
  const r = await invoke(createHealthHandler({ env, getRepository: () => repo() }), {});
  assert.equal(r.json.ready, true);
  assert.equal(r.json.checks.email.ok, false);
  assert.equal(r.json.checks.stripe.ok, false);
  assert.equal(r.json.checks.holdLimits.ok, false);
});

test("health: wrong key types and live Stripe keys are reported, not echoed", async () => {
  const env = { ...GOOD_ENV, SUPABASE_SECRET_KEY: "sb_publishable_zzz", STRIPE_SECRET_KEY: "sk_live_zzz" };
  const r = await invoke(createHealthHandler({ env, getRepository: () => repo() }), {});
  assert.match(r.json.checks.supabase.detail, /publishable key/);
  assert.match(r.json.checks.stripe.detail, /Live Stripe key refused/);
  assert.doesNotMatch(r.body, /sb_publishable_zzz|sk_live_zzz/);
});

test("health: database problems are classified", async () => {
  const fail = (message, code) => () => repo({ async getSettings() { const e = new Error(message); e.code = code; throw e; } });
  for (const [getRepository, reason] of [
    [fail("TypeError: fetch failed", ""), "network_error"],
    [fail("Invalid API key", ""), "database_auth_failed"],
    [fail("Could not find the table 'public.studio_settings' in the schema cache", "PGRST205"), "database_schema_missing"],
    [() => repo({ async getSettings() { return null; } }), "database_not_seeded"],
  ]) {
    const r = await invoke(createHealthHandler({ env: GOOD_ENV, getRepository }), {});
    assert.equal(r.json.checks.database.ok, false);
    assert.equal(r.json.checks.database.reason, reason);
    assert.equal(r.json.ready, false);
  }
  const partial = await invoke(createHealthHandler({ env: GOOD_ENV, getRepository: () => repo({ async getPackage(id) { return id === "legend" ? null : { id }; } }) }), {});
  assert.equal(partial.json.checks.database.reason, "packages_missing");
  assert.deepEqual(partial.json.checks.database.missingPackages, ["legend"]);
});

test("health: only GET", async () => {
  const r = await invoke(createHealthHandler({ env: GOOD_ENV, getRepository: () => repo() }), { method: "POST" });
  assert.equal(r.status, 405);
});
