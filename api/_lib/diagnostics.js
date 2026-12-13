"use strict";

// Value-free diagnostics for Preview / local deployments. They name what is
// wrong (a missing variable, an unreachable database…) but never print a
// value, a key or a URL. In Production the API keeps its short public
// messages and these details only go to the function logs.

// Diagnostics are shown only where it is certain this is not Production:
// a Vercel Preview/Development deployment (VERCEL_ENV), or a local run
// (no VERCEL_ENV and NODE_ENV not "production"). If Vercel's system
// variables were not exposed, a deployment counts as Production (fail-safe).
function diagnosticsEnabled(env = process.env) {
  if (env.VERCEL_ENV) return env.VERCEL_ENV !== "production";
  return env.NODE_ENV !== "production";
}

function isProduction(env = process.env) {
  return !diagnosticsEnabled(env);
}

// Names other tools use for Supabase settings (Vercel's Supabase integration,
// Next.js templates). This API does NOT read them — reporting that they are
// present explains a "missing SUPABASE_SECRET_KEY" quickly. Names only.
const SUPABASE_ALIASES = [
  "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY", "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_KEY",
  "SUPABASE_JWT_SECRET", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "POSTGRES_URL",
];

function presentAliases(env = process.env) {
  return SUPABASE_ALIASES.filter((name) => typeof env[name] === "string" && env[name].trim() !== "");
}

const HOST_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME"]);
const NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET", "ABORT_ERR", "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN"]);
const DB_DOWN_CODES = new Set(["PGRST000", "PGRST001", "PGRST002", "PGRST003", "57P01", "57P03", "53300"]);
const SCHEMA_CODES = new Set(["42P01", "42883", "3F000", "PGRST106", "PGRST202", "PGRST205"]);
const AUTH_CODES = new Set(["PGRST300", "PGRST301", "PGRST302", "28000", "28P01"]);

// One coarse reason for an unexpected data-access failure:
//   supabase_host_not_found     DNS: SUPABASE_URL points to a host that does not exist
//   network_error               no HTTP answer: refused, reset, timeout, TLS
//   database_unreachable        Supabase answered but its database did not (paused / restarting project)
//   database_auth_failed        the key was refused (wrong, revoked or from another project)
//   database_schema_missing     tables or functions not found (migrations not applied to this project)
//   database_permission_denied  the key has no rights on the tables (publishable key, grants)
//   database_not_seeded         studio settings missing (seed not applied)
//   database_error              anything else
function classifyDataError(error) {
  const code = String((error && error.code) || "");
  const status = Number((error && error.status) || 0);
  const message = String((error && error.message) || "");

  if (HOST_CODES.has(code)) return "supabase_host_not_found";
  if (NETWORK_CODES.has(code) || /fetch failed|network|aborted|socket|timed? ?out/i.test(message)) return "network_error";
  if (code === "42501" || /permission denied/i.test(message)) return "database_permission_denied";
  if (AUTH_CODES.has(code) || status === 401 || /invalid api key|no api key|invalid jwt|jwt|unauthorized|legacy api keys are disabled/i.test(message)) {
    return "database_auth_failed";
  }
  if (DB_DOWN_CODES.has(code) || status === 502 || status === 503 || status === 504 || status >= 520
    || /could not connect|connection refused|project is paused|paused/i.test(message)) {
    return "database_unreachable";
  }
  if (SCHEMA_CODES.has(code) || /does not exist|could not find the (table|function)|schema cache/i.test(message)) {
    return "database_schema_missing";
  }
  if (code === "PGRST116" || /settings missing/i.test(message)) return "database_not_seeded";
  return "database_error";
}

// Extra error fields for Preview / local only: {} in Production. Values must
// be coarse reasons or codes, never secrets, addresses or provider text.
function previewDetail(fields, env = process.env) {
  if (!diagnosticsEnabled(env)) return {};
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (v !== undefined && v !== null && v !== "") out[k] = v;
  }
  return Object.keys(out).length ? { diagnostic: out } : {};
}

module.exports = { previewDetail, diagnosticsEnabled, isProduction, presentAliases, classifyDataError, SUPABASE_ALIASES };
