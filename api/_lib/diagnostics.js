"use strict";

// Value-free diagnostics for Preview / local deployments. They name what is
// wrong (a missing variable, an unreachable database…) but never print a
// value, a key or a URL. In Production (VERCEL_ENV=production) the API keeps
// its short public messages and these details only go to the function logs.

function isProduction(env = process.env) {
  return env.VERCEL_ENV === "production";
}

const SCHEMA_CODES = new Set(["42P01", "42883", "3F000", "PGRST106", "PGRST202", "PGRST205"]);
const AUTH_CODES = new Set(["PGRST300", "PGRST301", "PGRST302", "401"]);

// One coarse reason for an unexpected data-access failure:
//   database_unreachable        network / DNS / timeout (wrong SUPABASE_URL, paused project)
//   database_auth_failed        the key was refused (wrong or revoked SUPABASE_SECRET_KEY)
//   database_schema_missing     tables or functions not found (migrations not applied)
//   database_permission_denied  the key has no rights (publishable key, grants)
//   database_not_seeded         studio settings missing (seed not applied)
//   database_error              anything else
function classifyDataError(error) {
  const code = String((error && error.code) || "");
  const message = String((error && error.message) || "");
  const cause = error && error.cause ? String(error.cause.code || error.cause.message || "") : "";
  const text = `${message} ${cause}`;

  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR|network|aborted|socket/i.test(text)) {
    return "database_unreachable";
  }
  if (AUTH_CODES.has(code) || /invalid api key|no api key|invalid jwt|jwt|unauthorized/i.test(message)) {
    return "database_auth_failed";
  }
  if (SCHEMA_CODES.has(code) || /does not exist|could not find the (table|function)|schema cache/i.test(message)) {
    return "database_schema_missing";
  }
  if (code === "42501" || /permission denied/i.test(message)) {
    return "database_permission_denied";
  }
  if (code === "PGRST116" || /settings missing/i.test(message)) {
    return "database_not_seeded";
  }
  return "database_error";
}

module.exports = { isProduction, classifyDataError };
