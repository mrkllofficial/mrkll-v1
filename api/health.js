"use strict";

// GET /api/health — configuration check for Preview and local deployments.
//
// Answers 404 in Production (VERCEL_ENV=production). Elsewhere it reports,
// for each part of the booking system, whether its environment variables are
// present and valid, and whether the database answers with the expected
// configuration. It never returns a value, a key or a URL: only variable
// names, "ok" flags and coarse reasons. Read-only: it writes nothing.
//
// 200 { environment, ready, checks: { <name>: { ok, variables, detail?, … } } }
// "ready" covers the public site only (Supabase + database); the other
// checks are reported for the staff area and the legacy endpoints.
// GET /api/health?live=1 adds { live: { siteHost, email, stripe } }: read-only
// calls to Brevo and Stripe and a probe of the Stripe webhook URL.
//
// "environment" is VERCEL_ENV. If it reads "local" on Vercel, the project
// does not expose Vercel's system variables: diagnostics are then hidden
// (treated as Production) — see _lib/diagnostics.js.

const { sendJson, sendError, allowMethods, getQuery } = require("./_lib/http");
const live = require("./_lib/live-checks");
const stripeLib = require("./_lib/stripe");
const config = require("./_lib/config");
const { isProduction, classifyDataError, presentAliases } = require("./_lib/diagnostics");
const db = require("./_lib/db");
const { initErrorDetail } = require("./availability");
const orders = require("./_lib/orders");
const googleDrive = require("./_lib/google-drive");

const PACKAGES = ["starter", "pro", "legend"];
const PUBLIC_SITE = ["supabase", "database"];

function check(variables, read) {
  try {
    const extra = read() || {};
    return { ok: true, variables, ...extra };
  } catch (error) {
    return {
      ok: false,
      variables,
      detail: error instanceof config.ConfigError || error instanceof googleDrive.DriveConfigError
        ? error.message : "Invalid configuration",
    };
  }
}

async function checkDatabase(getRepository) {
  let repository;
  try {
    repository = getRepository();
  } catch (error) {
    return { ok: false, reason: "not_configured", detail: initErrorDetail(error) };
  }
  try {
    const settings = await repository.getSettings();
    if (!settings || !settings.timezone) return { ok: false, reason: "database_not_seeded" };
    const found = await Promise.all(PACKAGES.map((id) => repository.getPackage(id)));
    const missing = PACKAGES.filter((id, i) => !found[i]);
    return {
      ok: missing.length === 0,
      timezone: settings.timezone,
      maxAdvanceDays: Number(settings.max_advance_days),
      minNoticeHours: Number(settings.min_notice_hours),
      packages: PACKAGES.filter((id, i) => found[i]),
      ...(missing.length ? { reason: "packages_missing", missingPackages: missing } : {}),
    };
  } catch (error) {
    return { ok: false, reason: classifyDataError(error), ...(error && error.status ? { httpStatus: error.status } : {}) };
  }
}

async function liveChecks(env, { fetchImpl, makeStripe }) {
  const out = {};
  let site = null;
  try {
    site = config.getSiteConfig(env);
    out.siteHost = live.checkSiteHost(site.siteUrl, env);
  } catch {
    out.siteHost = { ok: false, reason: "not_configured" };
  }
  try {
    out.email = await live.checkBrevo(config.getEmailConfig(env), { fetchImpl });
  } catch {
    out.email = { ok: false, reason: "not_configured" };
  }
  try {
    const cfg = config.getStripeConfig(env);
    if (!site) throw new Error("no site");
    out.stripe = await live.checkStripe({ stripe: makeStripe(cfg.secretKey), siteUrl: site.siteUrl, livemode: cfg.livemode, fetchImpl });
  } catch {
    out.stripe = { ok: false, reason: "not_configured" };
  }
  try {
    out.drive = await live.checkDrive(googleDrive.getDriveConfig(env), { fetchImpl });
  } catch {
    out.drive = { ok: false, reason: "not_configured" };
  }
  return out;
}

function createHealthHandler({
  env = process.env,
  getRepository = db.getRepository,
  fetchImpl = fetch,
  makeStripe = (key) => stripeLib.createStripeClient(key),
} = {}) {
  return async function healthHandler(req, res) {
    if (!allowMethods(req, res, ["GET"])) return;
    if (isProduction(env)) {
      return sendError(res, 404, "NOT_FOUND", "Not found.");
    }

    const checks = {
      supabase: check(["SUPABASE_URL", "SUPABASE_SECRET_KEY"], () => {
        config.getSupabaseConfig(env);
      }),
      site: check(["SITE_URL"], () => ({ host: new URL(config.getSiteConfig(env).siteUrl).host })),
      stripe: check(["STRIPE_SECRET_KEY"], () => ({ mode: config.getStripeConfig(env).livemode ? "live" : "test" })),
      stripeWebhook: check(["STRIPE_WEBHOOK_SECRET"], () => {
        config.getWebhookSecret(env);
      }),
      email: check(["BREVO_API_KEY"], () => {
        config.getEmailConfig(env);
      }),
      holdLimits: check(["BOOKING_IP_SALT"], () => {
        config.getIpSalt(env);
      }),
    };
    checks.database = checks.supabase.ok ? await checkDatabase(getRepository) : { ok: false, reason: "not_configured" };

    // Names (never values) of Supabase variables this API does not read,
    // e.g. from Vercel's Supabase integration: explains a "missing" key.
    const aliases = presentAliases(env);
    if (aliases.length) checks.supabase.otherSupabaseVariablesPresent = aliases;

    // "ready" = what the public site needs: the database behind the
    // availability calendars. Everything on the public pages is sent by the
    // visitor on WhatsApp or from their own e-mail app, so Brevo, Stripe,
    // SITE_URL and BOOKING_IP_SALT are only reported (staff area and
    // legacy endpoints), never required.
    const ready = PUBLIC_SITE.every((name) => checks[name].ok);

    // Mixing & Mastering orders need two more settings. They are reported
    // apart, so the booking readiness above keeps its meaning.
    const mixOrders = {
      orderLinks: check(["ORDER_LINK_SECRET"], () => { orders.getLinkSecret(env); }),
      drive: check(["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "GOOGLE_DRIVE_REFRESH_TOKEN", "GOOGLE_DRIVE_FOLDER_ID"],
        () => { googleDrive.getDriveConfig(env); }),
    };
    mixOrders.ready = mixOrders.orderLinks.ok && mixOrders.drive.ok;

    // ?live=1: also ask Brevo and Stripe (read-only) — see _lib/live-checks.js.
    if (getQuery(req).live === "1") {
      const results = await liveChecks(env, { fetchImpl, makeStripe });
      return sendJson(res, 200, {
        environment: env.VERCEL_ENV || "local",
        ready,
        checks,
        mixOrders,
        live: results,
      }, { "X-Robots-Tag": "noindex", "Cache-Control": "no-store" });
    }
    return sendJson(res, 200, {
      environment: env.VERCEL_ENV || "local",
      ready,
      checks,
      mixOrders,
    }, { "X-Robots-Tag": "noindex" });
  };
}

module.exports = createHealthHandler();
module.exports.createHealthHandler = createHealthHandler;
