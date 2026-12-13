"use strict";

// GET /api/health?live=1 — read-only checks of Brevo and Stripe, with fake
// providers (MOCKED: these tests do not prove the real accounts work).

const test = require("node:test");
const assert = require("node:assert/strict");
const live = require("../../api/_lib/live-checks");
const { createHealthHandler } = require("../../api/health");
const { invoke } = require("../helpers/http");

const SITE = "https://mrkll-v1-git-claude-elegant-hawking-oukftc-mrkll.vercel.app";
const EMAIL = { apiKey: "xkeysib-secret", sender: { email: "studios@mrkll.com", name: "MRKLL" }, studio: { email: "studios@mrkll.com" } };
const res = (status, body) => ({ status, json: async () => body, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });

function brevoFetch(account, senders) {
  return async (url, init) => {
    assert.equal(init.headers["api-key"], EMAIL.apiKey);
    assert.ok(!init.method || init.method === "GET", "read-only");
    if (url.endsWith("/account")) return account;
    if (url.endsWith("/senders")) return senders;
    throw new Error(url);
  };
}

test("Brevo: key accepted and sender verified → ok; each failure has its reason", async () => {
  const ok = await live.checkBrevo(EMAIL, { fetchImpl: brevoFetch(res(200, { email: "x" }), res(200, { senders: [{ email: "Studios@mrkll.com", active: true }] })) });
  assert.deepEqual(ok, { ok: true, keyAccepted: true, senderListed: true, senderActive: true });
  const ip = await live.checkBrevo(EMAIL, { fetchImpl: brevoFetch(res(401, { code: "unauthorized", message: "We have detected you are using an unrecognised IP address 2001:db8::1" }), null) });
  assert.deepEqual(ip, { ok: false, reason: "brevo_ip_not_authorised", httpStatus: 401 });
  const key = await live.checkBrevo(EMAIL, { fetchImpl: brevoFetch(res(401, { message: "Key not found" }), null) });
  assert.equal(key.reason, "brevo_key_invalid");
  const sender = await live.checkBrevo(EMAIL, { fetchImpl: brevoFetch(res(200, {}), res(200, { senders: [{ email: "other@mrkll.com", active: true }] })) });
  assert.deepEqual(sender, { ok: false, keyAccepted: true, senderListed: false, senderActive: false, reason: "brevo_sender_not_listed" });
  const inactive = await live.checkBrevo(EMAIL, { fetchImpl: brevoFetch(res(200, {}), res(200, { senders: [{ email: "studios@mrkll.com", active: false }] })) });
  assert.equal(inactive.reason, "brevo_sender_not_active");
  const down = await live.checkBrevo(EMAIL, { fetchImpl: async () => { throw Object.assign(new Error("x"), { name: "TimeoutError" }); } });
  assert.deepEqual(down, { ok: false, reason: "brevo_unreachable", error: "TimeoutError" });
});

const endpoint = (o = {}) => ({
  url: `${SITE}/api/stripe-webhook`, status: "enabled", livemode: false,
  enabled_events: [...live.REQUIRED_EVENTS], ...o,
});
const stripeWith = (data) => ({ webhookEndpoints: { list: async () => ({ data }) } });

test("Stripe: endpoint for this site, enabled, right events, reachable → ok", async () => {
  const probes = [];
  const r = await live.checkStripe({ stripe: stripeWith([endpoint()]), siteUrl: SITE, livemode: false,
    probe: async (url) => { probes.push(url); return { reachable: true, httpStatus: 400 }; } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.endpointsForSite, [{ status: "enabled", livemode: false, missingEvents: [], hasProtectionBypassParam: false, reachable: true, httpStatus: 400 }]);
  assert.equal(probes.length, 1);
});

test("Stripe: the usual Preview problems are named", async () => {
  const blocked = await live.checkStripe({ stripe: stripeWith([endpoint()]), siteUrl: SITE, livemode: false,
    probe: async () => ({ reachable: false, httpStatus: 401, reason: "blocked_by_vercel_deployment_protection" }) });
  assert.equal(blocked.reason, "webhook_blocked_by_vercel_deployment_protection");
  const none = await live.checkStripe({ stripe: stripeWith([endpoint({ url: "https://mrkll.com/api/stripe-webhook" })]), siteUrl: SITE, livemode: false, probe: async () => ({ reachable: true, httpStatus: 400 }) });
  assert.equal(none.reason, "no_webhook_endpoint_for_site");
  assert.deepEqual(none.webhookEndpointsForOtherHosts, ["mrkll.com"]);
  const events = await live.checkStripe({ stripe: stripeWith([endpoint({ enabled_events: ["checkout.session.completed"] })]), siteUrl: SITE, livemode: false, probe: async () => ({ reachable: true, httpStatus: 400 }) });
  assert.equal(events.reason, "webhook_events_missing");
  assert.ok(events.endpointsForSite[0].missingEvents.includes("checkout.session.expired"));
  const all = await live.checkStripe({ stripe: stripeWith([endpoint({ enabled_events: ["*"] })]), siteUrl: SITE, livemode: false, probe: async () => ({ reachable: true, httpStatus: 400 }) });
  assert.equal(all.ok, true);
  const liveKey = await live.checkStripe({ stripe: stripeWith([]), siteUrl: SITE, livemode: true });
  assert.equal(liveKey.reason, "live_key_refused_for_preview");
  const bad = await live.checkStripe({ stripe: { webhookEndpoints: { list: async () => { throw Object.assign(new Error("x"), { type: "StripeAuthenticationError" }); } } }, siteUrl: SITE, livemode: false });
  assert.equal(bad.reason, "stripe_key_invalid");
  const bypass = await live.checkStripe({ stripe: stripeWith([endpoint({ url: `${SITE}/api/stripe-webhook?x-vercel-protection-bypass=SECRETVALUE123` })]), siteUrl: SITE, livemode: false, probe: async () => ({ reachable: true, httpStatus: 400 }) });
  assert.equal(bypass.ok, true);
  assert.equal(bypass.endpointsForSite[0].hasProtectionBypassParam, true);
  assert.doesNotMatch(JSON.stringify(bypass), /SECRETVALUE123/, "the bypass value never comes back");
});

test("webhook probe: our handler (400 signature) vs Vercel's login page", async () => {
  const ours = await live.probeWebhook("https://x/api/stripe-webhook", { fetchImpl: async () => res(400, { error: { code: "INVALID_SIGNATURE" } }) });
  assert.deepEqual(ours, { reachable: true, httpStatus: 400 });
  const vercel = await live.probeWebhook("https://x/api/stripe-webhook", { fetchImpl: async () => res(401, "<title>Vercel Authentication</title>") });
  assert.deepEqual(vercel, { reachable: false, httpStatus: 401, reason: "blocked_by_vercel_deployment_protection" });
  const redirect = await live.probeWebhook("https://x/api/stripe-webhook", { fetchImpl: async () => res(302, "") });
  assert.equal(redirect.reason, "blocked_by_vercel_deployment_protection");
});

test("site host: SITE_URL must be this deployment's host on Preview", () => {
  assert.equal(live.checkSiteHost(SITE, { VERCEL_BRANCH_URL: new URL(SITE).host, VERCEL_URL: "mrkll-v1-abc-mrkll.vercel.app" }).ok, true);
  const other = live.checkSiteHost("https://mrkll.com", { VERCEL_BRANCH_URL: new URL(SITE).host });
  assert.equal(other.reason, "site_url_is_another_host");
});

test("health ?live=1: Preview only, no secret in the answer", async () => {
  const env = {
    VERCEL_ENV: "preview", SITE_URL: SITE, VERCEL_BRANCH_URL: new URL(SITE).host,
    BREVO_API_KEY: "xkeysib-secret", STRIPE_SECRET_KEY: "sk_test_secretvalue", STRIPE_WEBHOOK_SECRET: "whsec_secret",
  };
  const handler = createHealthHandler({
    env,
    getRepository: () => { throw new Error("no db"); },
    fetchImpl: async (url) => (String(url).includes("brevo") ? (String(url).endsWith("/account") ? res(200, {}) : res(200, { senders: [{ email: "studios@mrkll.com", active: true }] })) : res(400, { error: { code: "INVALID_SIGNATURE" } })),
    makeStripe: () => stripeWith([endpoint()]),
  });
  const r = await invoke(handler, { method: "GET", url: "/api/health?live=1" });
  assert.equal(r.status, 200);
  assert.equal(r.json.live.email.ok, true);
  assert.equal(r.json.live.stripe.ok, true);
  assert.equal(r.json.live.siteHost.ok, true);
  assert.doesNotMatch(r.body, /secret|xkeysib|whsec_/);
  const prod = createHealthHandler({ env: { ...env, VERCEL_ENV: "production" } });
  assert.equal((await invoke(prod, { method: "GET", url: "/api/health?live=1" })).status, 404);
});

// Google Drive (MOCKED Google: proves the checks and the answer shape only).
const DRIVE = { clientId: "123-abc.apps.googleusercontent.com", clientSecret: "GOCSPX-secret", refreshToken: "1//refresh-secret", folderId: "FOLDERid_0123456789" };
function driveFetch({ token = { ok: true, ...res(200, { access_token: "ya29.secret", expires_in: 3600 }) }, folder } = {}) {
  return async (url, init = {}) => {
    if (String(url).startsWith("https://oauth2.googleapis.com/token")) return token;
    assert.ok(!init.method || init.method === "GET", "read-only");
    assert.match(String(url), /\/drive\/v3\/files\/FOLDERid_0123456789\?/);
    return folder;
  };
}

test("Drive: token accepted and root folder usable → ok; each failure has its reason", async () => {
  const folder = { id: DRIVE.folderId, mimeType: "application/vnd.google-apps.folder", trashed: false, ownedByMe: true };
  const ok = await live.checkDrive(DRIVE, { fetchImpl: driveFetch({ folder: { ok: true, ...res(200, folder) } }) });
  assert.equal(ok.ok, true);
  const revoked = await live.checkDrive(DRIVE, { fetchImpl: driveFetch({ token: { ok: false, ...res(400, { error: "invalid_grant" }) } }) });
  assert.deepEqual([revoked.ok, revoked.reason], [false, "invalid_grant"]);
  const trashed = await live.checkDrive(DRIVE, { fetchImpl: driveFetch({ folder: { ok: true, ...res(200, { ...folder, trashed: true }) } }) });
  assert.deepEqual([trashed.ok, trashed.reason], [false, "drive_root_in_trash"]);
  const missing = await live.checkDrive(DRIVE, { fetchImpl: driveFetch({ folder: { ok: false, ...res(404, { error: { errors: [{ reason: "notFound" }] } }) } }) });
  assert.deepEqual([missing.ok, missing.folderFound, missing.reason], [false, false, "notFound"]);
  assert.doesNotMatch(JSON.stringify([ok, revoked, trashed, missing]), /secret|ya29|GOCSPX/);
});

test("health: Mixing & Mastering settings reported apart, names only", async () => {
  const handler = createHealthHandler({ env: { VERCEL_ENV: "preview", ORDER_LINK_SECRET: "short" }, getRepository: () => { throw new Error("no db"); } });
  const r = await invoke(handler, { method: "GET", url: "/api/health" });
  assert.equal(r.json.mixOrders.ready, false);
  assert.match(r.json.mixOrders.orderLinks.detail, /at least 32/);
  assert.match(r.json.mixOrders.drive.detail, /GOOGLE_DRIVE_REFRESH_TOKEN/);
  const good = createHealthHandler({
    env: { VERCEL_ENV: "preview", ORDER_LINK_SECRET: "x".repeat(40), GOOGLE_OAUTH_CLIENT_ID: DRIVE.clientId, GOOGLE_OAUTH_CLIENT_SECRET: "s", GOOGLE_DRIVE_REFRESH_TOKEN: "t", GOOGLE_DRIVE_FOLDER_ID: DRIVE.folderId },
    getRepository: () => { throw new Error("no db"); },
  });
  const g = await invoke(good, { method: "GET", url: "/api/health" });
  assert.equal(g.json.mixOrders.ready, true);
  assert.doesNotMatch(g.body, /xxxxxxxx/);
});
