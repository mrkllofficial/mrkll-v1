"use strict";

// Live, read-only checks of the external services, for GET /api/health?live=1
// on Preview / local deployments (never in Production). Nothing is created,
// sent or charged. Answers carry reasons, hosts and flags only — never a
// key, a secret, an e-mail address, a full URL or a query string.
//
//   email   Brevo: the API key is accepted (GET /v3/account) and the sender
//           address is a verified, active sender (GET /v3/senders).
//   stripe  the key is a TEST key Stripe accepts; webhook endpoints of this
//           site exist, are enabled and listen to the events the booking
//           system needs.
//   webhookReachable  a POST to each endpoint URL (exactly as Stripe will
//           call it) reaches this API — and not Vercel's login page, which is
//           what Stripe gets when Vercel Authentication protects a Preview.

const { brevoHint } = require("./brevo");

const REQUIRED_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "charge.refunded",
];
const WEBHOOK_PATH = "/api/stripe-webhook";

async function checkBrevo(email, { fetchImpl = fetch } = {}) {
  const headers = { "api-key": email.apiKey, accept: "application/json" };
  const get = async (path) => {
    const r = await fetchImpl(`https://api.brevo.com/v3${path}`, { headers, signal: AbortSignal.timeout(8000) });
    let body = null;
    try { body = await r.json(); } catch { body = null; }
    return { status: r.status, body };
  };
  try {
    const account = await get("/account");
    if (account.status !== 200) return { ok: false, reason: brevoHint(account.status, account.body), httpStatus: account.status };
    const senders = await get("/senders");
    if (senders.status !== 200) return { ok: false, keyAccepted: true, reason: brevoHint(senders.status, senders.body), httpStatus: senders.status };
    const list = (senders.body && Array.isArray(senders.body.senders)) ? senders.body.senders : [];
    const match = list.find((s) => String(s.email || "").toLowerCase() === email.sender.email.toLowerCase());
    const senderActive = Boolean(match && match.active !== false);
    return {
      ok: senderActive,
      keyAccepted: true,
      senderListed: Boolean(match),
      senderActive,
      ...(senderActive ? {} : { reason: match ? "brevo_sender_not_active" : "brevo_sender_not_listed" }),
    };
  } catch (error) {
    return { ok: false, reason: "brevo_unreachable", error: error && error.name };
  }
}

function eventsMissing(enabled) {
  const set = new Set(enabled || []);
  if (set.has("*")) return [];
  return REQUIRED_EVENTS.filter((e) => !set.has(e));
}

// Does a POST reach our webhook handler? It answers 400 (no signature);
// Vercel Authentication answers 401/302/403 with its own page.
async function probeWebhook(url, { fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(url, {
      method: "POST", redirect: "manual", body: "{}",
      headers: { "content-type": "application/json", "user-agent": "mrkll-health-probe" },
      signal: AbortSignal.timeout(8000),
    });
    let body = "";
    try { body = await r.text(); } catch { body = ""; }
    if (r.status === 400 && /INVALID_SIGNATURE|signature/i.test(body)) return { reachable: true, httpStatus: 400 };
    const vercelLogin = r.status === 401 || r.status === 403 || (r.status >= 300 && r.status < 400)
      || /vercel authentication|_vercel_sso|vercel\.com\/sso/i.test(body);
    return {
      reachable: false,
      httpStatus: r.status,
      reason: vercelLogin ? "blocked_by_vercel_deployment_protection" : "unexpected_answer",
    };
  } catch (error) {
    return { reachable: false, reason: "network_error", error: error && error.name };
  }
}

async function checkStripe({ stripe, siteUrl, livemode, fetchImpl = fetch, probe = probeWebhook }) {
  if (livemode) return { ok: false, reason: "live_key_refused_for_preview" };
  let endpoints;
  try {
    const list = await stripe.webhookEndpoints.list({ limit: 100 });
    endpoints = list.data || [];
  } catch (error) {
    return {
      ok: false,
      keyAccepted: !(error && error.type === "StripeAuthenticationError"),
      reason: error && error.type === "StripeAuthenticationError" ? "stripe_key_invalid"
        : error && error.type === "StripePermissionError" ? "stripe_key_cannot_read_webhooks" : "stripe_error",
    };
  }
  const site = new URL(siteUrl);
  const mine = endpoints.filter((e) => {
    try {
      const u = new URL(e.url);
      return u.host === site.host && u.pathname === WEBHOOK_PATH;
    } catch {
      return false;
    }
  });
  const otherHosts = [...new Set(endpoints
    .map((e) => { try { const u = new URL(e.url); return u.pathname === WEBHOOK_PATH ? u.host : null; } catch { return null; } })
    .filter((h) => h && h !== site.host))];
  const described = [];
  for (const e of mine) {
    const u = new URL(e.url);
    described.push({
      status: e.status,
      livemode: Boolean(e.livemode),
      missingEvents: eventsMissing(e.enabled_events),
      hasProtectionBypassParam: u.searchParams.has("x-vercel-protection-bypass"),
      ...(await probe(e.url, { fetchImpl })),
    });
  }
  const good = described.filter((d) => d.status === "enabled" && !d.livemode && d.missingEvents.length === 0 && d.reachable);
  let reason;
  if (!mine.length) reason = "no_webhook_endpoint_for_site";
  else if (!good.length) {
    reason = described.some((d) => d.reason === "blocked_by_vercel_deployment_protection") ? "webhook_blocked_by_vercel_deployment_protection"
      : described.some((d) => d.missingEvents.length) ? "webhook_events_missing"
        : described.some((d) => d.status !== "enabled") ? "webhook_disabled" : "webhook_not_reachable";
  }
  return {
    ok: good.length > 0,
    keyAccepted: true,
    mode: "test",
    siteHost: site.host,
    endpointsForSite: described,
    ...(otherHosts.length ? { webhookEndpointsForOtherHosts: otherHosts } : {}),
    ...(reason ? { reason } : {}),
  };
}

// Which host the deployment is served on vs SITE_URL (Stripe return URLs,
// e-mail links and allowed origins all derive from SITE_URL).
function checkSiteHost(siteUrl, env) {
  const site = new URL(siteUrl).host;
  const deployment = ["VERCEL_BRANCH_URL", "VERCEL_URL"].map((n) => env[n]).filter(Boolean);
  if (!deployment.length) return { ok: true, siteHost: site, note: "not on Vercel" };
  const matches = deployment.includes(site);
  return {
    ok: matches,
    siteHost: site,
    deploymentHosts: deployment,
    ...(matches ? {} : { reason: "site_url_is_another_host", hint: "Payments made here return to SITE_URL's host and its webhook" }),
  };
}

// Google Drive (Mixing & Mastering uploads): the refresh token is accepted
// and the root upload folder exists, is a folder, is not in the trash and
// belongs to the authorised account. Read-only: nothing is created.
async function checkDrive(cfg, { fetchImpl = fetch, createDriveClient = require("./google-drive").createDriveClient } = {}) {
  const drive = createDriveClient(cfg, { fetchImpl });
  try {
    await drive.accessToken();
  } catch (error) {
    return { ok: false, reason: (error && error.reason) || "google_token_refresh_failed", httpStatus: error && error.status };
  }
  try {
    const folder = await drive.getFile(cfg.folderId);
    const isFolder = folder.mimeType === "application/vnd.google-apps.folder";
    const ok = isFolder && !folder.trashed && folder.ownedByMe !== false;
    return {
      ok, tokenAccepted: true, folderFound: true, isFolder,
      trashed: Boolean(folder.trashed), ownedByAuthorisedAccount: folder.ownedByMe !== false,
      ...(ok ? {} : { reason: !isFolder ? "drive_root_not_a_folder" : folder.trashed ? "drive_root_in_trash" : "drive_root_not_owned" }),
    };
  } catch (error) {
    return { ok: false, tokenAccepted: true, folderFound: false, reason: (error && error.reason) || "drive_folder_unreadable", httpStatus: error && error.status };
  }
}

module.exports = { checkDrive, checkBrevo, checkStripe, probeWebhook, checkSiteHost, eventsMissing, REQUIRED_EVENTS };
