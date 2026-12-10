"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { diagnosticsEnabled, isProduction, presentAliases, classifyDataError } = require("../../api/_lib/diagnostics");
const { toDbError } = require("../../api/_lib/db");
const { initErrorDetail } = require("../../api/availability");
const { ConfigError } = require("../../api/_lib/config");
const core = require("../../js/booking-core");

test("diagnostics only where it is certain this is not Production", () => {
  assert.equal(diagnosticsEnabled({ VERCEL_ENV: "preview" }), true);
  assert.equal(diagnosticsEnabled({ VERCEL_ENV: "development" }), true);
  assert.equal(diagnosticsEnabled({ VERCEL_ENV: "production" }), false);
  assert.equal(diagnosticsEnabled({ NODE_ENV: "production" }), false, "on Vercel without system variables: hidden");
  assert.equal(diagnosticsEnabled({}), true, "local run");
  assert.equal(isProduction({ VERCEL_ENV: "production", NODE_ENV: "development" }), true);
});

test("other Supabase variable names are reported by name only", () => {
  const env = { SUPABASE_SERVICE_ROLE_KEY: "eyJsecret", NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co", SUPABASE_ANON_KEY: " ", OTHER: "1" };
  assert.deepEqual(presentAliases(env), ["SUPABASE_SERVICE_ROLE_KEY", "NEXT_PUBLIC_SUPABASE_URL"]);
});

test("each failure has its own reason", () => {
  const e = (message, code, status) => Object.assign(new Error(message), { code, status });
  const cases = [
    [e("TypeError: fetch failed", "ENOTFOUND"), "supabase_host_not_found"],
    [e("TypeError: fetch failed", "ECONNREFUSED"), "network_error"],
    [e("TypeError: fetch failed", ""), "network_error"],
    [e("x", "UND_ERR_CONNECT_TIMEOUT"), "network_error"],
    [e("Invalid API key", "", 401), "database_auth_failed"],
    [e("Unauthorized", "", 401), "database_auth_failed"],
    [e("Could not query the database for the schema cache. Retrying.", "PGRST002", 503), "database_unreachable"],
    [e("<html>Bad gateway</html>", "", 502), "database_unreachable"],
    [e("permission denied for table studio_settings", "42501", 401), "database_permission_denied"],
    [e("Could not find the table 'public.packages' in the schema cache", "PGRST205", 404), "database_schema_missing"],
    [e("JSON object requested, multiple (or no) rows returned", "PGRST116", 406), "database_not_seeded"],
    [e("boom", "XX000", 500), "database_error"],
  ];
  for (const [error, reason] of cases) assert.equal(classifyDataError(error), reason, error.message);
});

test("toDbError keeps the HTTP status and only the code of a network cause", () => {
  const net = toDbError({ message: "TypeError: fetch failed", code: "", details: "TypeError: fetch failed\n\nCaused by: Error: getaddrinfo ENOTFOUND abc.supabase.co (ENOTFOUND)\n at ..." }, 0);
  assert.equal(net.code, "ENOTFOUND");
  assert.doesNotMatch(JSON.stringify({ ...net, message: net.message }), /abc\.supabase\.co/);
  assert.equal(toDbError({ message: "Invalid API key" }, 401).status, 401);
  assert.equal(toDbError({ message: "x", code: "42501" }, 403).code, "42501");
});

test("initialisation errors are described without values", () => {
  assert.equal(initErrorDetail(new ConfigError("Missing environment variable SUPABASE_URL")), "Missing environment variable SUPABASE_URL");
  assert.equal(initErrorDetail(new Error("Invalid supabaseUrl: https://secret")), "The Supabase client rejected SUPABASE_URL or SUPABASE_SECRET_KEY");
  assert.equal(initErrorDetail(new TypeError("sb_secret_xyz something")), "Unable to initialise data access (TypeError)");
});

test("checkout shows the diagnostic only when the API sends one", () => {
  assert.equal(core.diagnosticText({ code: "CONFIG_ERROR", message: "x" }), "");
  assert.equal(core.diagnosticText(null), "");
  assert.match(core.diagnosticText({ detail: "Missing environment variable SUPABASE_SECRET_KEY", otherSupabaseVariables: ["SUPABASE_SERVICE_ROLE_KEY"] }),
    /^Diagnostic \(not shown in production\): Missing environment variable SUPABASE_SECRET_KEY\. Also set, but not read by this site: SUPABASE_SERVICE_ROLE_KEY\.$/);
  assert.match(core.diagnosticText({ reason: "supabase_host_not_found" }), /SUPABASE_URL points to a host that does not exist/);
  assert.match(core.diagnosticText({ reason: "database_auth_failed" }), /refused SUPABASE_SECRET_KEY/);
  assert.match(core.diagnosticText({ reason: "something_new" }), /something_new/);
});
