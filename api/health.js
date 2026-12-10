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
//
// "environment" is VERCEL_ENV. If it reads "local" on Vercel, the project
// does not expose Vercel's system variables: diagnostics are then hidden
// (treated as Production) — see _lib/diagnostics.js.

const { sendJson, sendError, allowMethods } = require("./_lib/http");
const config = require("./_lib/config");
const { isProduction, classifyDataError, presentAliases } = require("./_lib/diagnostics");
const db = require("./_lib/db");
const { initErrorDetail } = require("./availability");

const PACKAGES = ["starter", "pro", "legend"];

function check(variables, read) {
  try {
    const extra = read() || {};
    return { ok: true, variables, ...extra };
  } catch (error) {
    return {
      ok: false,
      variables,
      detail: error instanceof config.ConfigError ? error.message : "Invalid configuration",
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

function createHealthHandler({ env = process.env, getRepository = db.getRepository } = {}) {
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

    const ready = Object.values(checks).every((c) => c.ok);
    return sendJson(res, 200, {
      environment: env.VERCEL_ENV || "local",
      ready,
      checks,
    }, { "X-Robots-Tag": "noindex" });
  };
}

module.exports = createHealthHandler();
module.exports.createHealthHandler = createHealthHandler;
