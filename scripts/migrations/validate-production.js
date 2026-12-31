#!/usr/bin/env node
"use strict";

// Validates a PRODUCTION database request BEFORE any database access.
//
//   node scripts/migrations/validate-production.js supabase/deploy/production-request.json
//
// The request names an action, never a SQL file:
//   preflight  read-only: connection, PostgreSQL version, the database is
//              empty (no table in schema public). Nothing is written.
//   setup      the whole ordered plan (supabase/deploy/production-plan.json)
//              on an EMPTY database, then the read-only status check.
//   status     read-only: supabase/status.sql and the expected final state.
//   upgrade    on the ALREADY SET UP database: the migrations written after
//              the setup (supabase/deploy/production-upgrades.json), in
//              order, each one transaction; read-only status checks before
//              (the database must be the MRKLL setup) and after.
//
// Checks (all must pass, otherwise exit code 1 and nothing is executed):
//   * request format: known fields only, target "production", known
//     action, plan_sha256 = SHA-256 of the plan file in this commit;
//     for "upgrade" (and only for it) upgrades_sha256 = SHA-256 of
//     supabase/deploy/production-upgrades.json;
//   * the plan: every migration of supabase/migrations EXCEPT migration 14
//     (CRM), in order, then seed.sql and holidays.sql; nothing else (no
//     staging maintenance or inspection file, no cron.sql); every file a
//     regular file inside the repository with the expected SHA-256, one
//     transaction, no psql meta-commands;
//   * the upgrades: exactly the migrations of AFTER_SETUP_MIGRATIONS, in
//     file-name order, each with its expected SHA-256 (never a file of
//     the setup plan, never migration 14);
//   * the GitHub environment supabase-production exists with a required
//     reviewer and exactly this branch as deployment branch.
// Staging is never involved: its workflow, request file and environment
// (supabase-staging) are separate and refuse target "production".

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { lintSql } = require("./sql-lint");
const { checkEnvironmentProtection, RequestError } = require("./validate-request");

const ENVIRONMENT = "supabase-production";
const PLAN_PATH = "supabase/deploy/production-plan.json";
const UPGRADES_PATH = "supabase/deploy/production-upgrades.json";
const MIGRATIONS_DIR = "supabase/migrations";
// Migration 14 (CRM) never goes to Production.
const EXCLUDED_MIGRATION = "supabase/migrations/20261223000000_inquiries_clients.sql";
// Migrations written after the Production setup (run 51469007794, plan
// 8fb68d88…): never part of the setup plan, which stays exactly as it was
// applied. Each one reaches Production only through its own reviewed,
// approved run of the "upgrade" action (docs/production-setup.md), never
// through "setup".
const AFTER_SETUP_MIGRATIONS = new Set(["supabase/migrations/20261230000000_launch_prices.sql"]);
const ACTIONS = new Set(["preflight", "setup", "status", "upgrade"]);
const ALLOWED_KEYS = new Set(["version", "target", "action", "plan_sha256", "upgrades_sha256", "request_id", "reason"]);
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_FILE_BYTES = 1024 * 1024;

const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

function readRepoFile(root, relative, problems, label) {
  if (typeof relative !== "string" || path.isAbsolute(relative) || relative.split("/").includes("..")) {
    problems.push(`${label}: invalid path`);
    return null;
  }
  const full = path.join(root, relative);
  let stat;
  try {
    stat = fs.lstatSync(full);
  } catch {
    problems.push(`${label}: ${relative} does not exist in this commit`);
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    problems.push(`${label}: ${relative} must be a regular file (no symlink)`);
    return null;
  }
  const real = fs.realpathSync(full);
  if (!real.startsWith(fs.realpathSync(root) + path.sep)) {
    problems.push(`${label}: ${relative} is outside the repository`);
    return null;
  }
  if (stat.size > MAX_FILE_BYTES) {
    problems.push(`${label}: ${relative} is larger than ${MAX_FILE_BYTES} bytes`);
    return null;
  }
  return fs.readFileSync(full);
}

// The only acceptable plan: every migration in the repository except
// migration 14 and the migrations written after the setup, in file-name
// order, then the seed and the holidays.
function expectedPlanFiles(root) {
  const migrations = fs.readdirSync(path.join(root, MIGRATIONS_DIR))
    .filter((f) => /^[0-9]{14}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((f) => `${MIGRATIONS_DIR}/${f}`)
    .filter((f) => f !== EXCLUDED_MIGRATION && !AFTER_SETUP_MIGRATIONS.has(f));
  return [...migrations, "supabase/seed.sql", "supabase/holidays.sql"];
}

function validatePlan(rawPlan, root) {
  const problems = [];
  let plan;
  try {
    plan = JSON.parse(rawPlan);
  } catch {
    throw new RequestError(["plan: not valid JSON"]);
  }
  if (!plan || plan.version !== 1 || plan.target !== "production" || !Array.isArray(plan.steps)) {
    throw new RequestError(['plan: must be {"version": 1, "target": "production", "steps": [...]}']);
  }
  const files = plan.steps.map((s) => s && s.file);
  if (files.includes(EXCLUDED_MIGRATION)) problems.push("plan: migration 14 (CRM) is excluded from Production");
  const expected = expectedPlanFiles(root);
  if (JSON.stringify(files) !== JSON.stringify(expected)) {
    problems.push(`plan: steps must be exactly, in this order: ${expected.join(", ")}`);
  }
  plan.steps.forEach((step, i) => {
    const label = `plan step ${i + 1}`;
    if (!step || typeof step !== "object" || Object.keys(step).some((k) => k !== "file" && k !== "sha256")) {
      problems.push(`${label}: only "file" and "sha256" are accepted`);
      return;
    }
    if (typeof step.sha256 !== "string" || !SHA256_RE.test(step.sha256)) {
      problems.push(`${label}: "sha256" must be 64 lowercase hex characters`);
      return;
    }
    const content = readRepoFile(root, step.file, problems, label);
    if (!content) return;
    const actual = sha256(content);
    if (actual !== step.sha256) problems.push(`${label}: SHA-256 mismatch for ${step.file} (expected ${step.sha256}, found ${actual})`);
    for (const p of lintSql(content.toString("utf8"))) problems.push(`${label} (${step.file}): ${p}`);
  });
  if (problems.length) throw new RequestError(problems);
  return plan.steps.map((s) => ({ file: s.file, sha256: s.sha256 }));
}

// The only acceptable upgrade list: every after-setup migration, in
// file-name order, each with the hash of the reviewed file.
function validateUpgrades(rawUpgrades, root, planFiles) {
  const problems = [];
  let list;
  try {
    list = JSON.parse(rawUpgrades);
  } catch {
    throw new RequestError(["upgrades: not valid JSON"]);
  }
  if (!list || list.version !== 1 || list.target !== "production" || !Array.isArray(list.steps)) {
    throw new RequestError(['upgrades: must be {"version": 1, "target": "production", "steps": [...]}']);
  }
  const files = list.steps.map((s) => s && s.file);
  const expected = [...AFTER_SETUP_MIGRATIONS].sort();
  if (files.includes(EXCLUDED_MIGRATION)) problems.push("upgrades: migration 14 (CRM) is excluded from Production");
  for (const f of files) if (planFiles.includes(f)) problems.push(`upgrades: ${f} is a step of the setup plan, already applied`);
  if (JSON.stringify(files) !== JSON.stringify(expected)) {
    problems.push(`upgrades: steps must be exactly, in this order: ${expected.join(", ")}`);
  }
  list.steps.forEach((step, i) => {
    const label = `upgrade step ${i + 1}`;
    if (!step || typeof step !== "object" || Object.keys(step).some((k) => k !== "file" && k !== "sha256")) {
      problems.push(`${label}: only "file" and "sha256" are accepted`);
      return;
    }
    if (typeof step.sha256 !== "string" || !SHA256_RE.test(step.sha256)) {
      problems.push(`${label}: "sha256" must be 64 lowercase hex characters`);
      return;
    }
    const content = readRepoFile(root, step.file, problems, label);
    if (!content) return;
    const actual = sha256(content);
    if (actual !== step.sha256) problems.push(`${label}: SHA-256 mismatch for ${step.file} (expected ${step.sha256}, found ${actual})`);
    for (const p of lintSql(content.toString("utf8"))) problems.push(`${label} (${step.file}): ${p}`);
  });
  if (problems.length) throw new RequestError(problems);
  return list.steps.map((s) => ({ file: s.file, sha256: s.sha256 }));
}

function validateProductionRequest(rawJson, root) {
  let req;
  try {
    req = JSON.parse(rawJson);
  } catch {
    throw new RequestError(["request: not valid JSON"]);
  }
  if (req === null || typeof req !== "object" || Array.isArray(req)) throw new RequestError(["request: must be a JSON object"]);

  const problems = [];
  for (const key of Object.keys(req)) {
    if (!ALLOWED_KEYS.has(key)) problems.push(`request: unknown field "${key}" (SQL files, inline SQL or extra options are not accepted)`);
  }
  if (req.version !== 1) problems.push('request: "version" must be 1');
  if (req.target !== "production") problems.push('request: "target" must be "production"');
  if (!ACTIONS.has(req.action)) problems.push('request: "action" must be "preflight", "setup", "status" or "upgrade"');
  if (req.action === "upgrade") {
    if (typeof req.upgrades_sha256 !== "string" || !SHA256_RE.test(req.upgrades_sha256)) problems.push('request: "upgrades_sha256" must be 64 lowercase hex characters');
  } else if (req.upgrades_sha256 !== undefined) {
    problems.push('request: "upgrades_sha256" is only accepted with the action "upgrade"');
  }
  if (typeof req.plan_sha256 !== "string" || !SHA256_RE.test(req.plan_sha256)) problems.push('request: "plan_sha256" must be 64 lowercase hex characters');
  if (typeof req.request_id !== "string" || !REQUEST_ID_RE.test(req.request_id)) problems.push('request: "request_id" must be 1-64 characters [A-Za-z0-9._-]');
  if (typeof req.reason !== "string" || req.reason.trim().length < 3 || req.reason.length > 200 || [...req.reason].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) {
    problems.push('request: "reason" must be 3-200 printable characters on one line');
  }
  if (problems.length) throw new RequestError(problems);

  const rawPlan = readRepoFile(root, PLAN_PATH, problems, "plan");
  if (!rawPlan) throw new RequestError(problems);
  const planSha = sha256(rawPlan);
  if (planSha !== req.plan_sha256) throw new RequestError([`plan: SHA-256 mismatch for ${PLAN_PATH} (expected ${req.plan_sha256}, found ${planSha})`]);
  const steps = validatePlan(rawPlan.toString("utf8"), root);

  let upgrades = [];
  let upgradesSha256 = "";
  if (req.action === "upgrade") {
    const rawUpgrades = readRepoFile(root, UPGRADES_PATH, problems, "upgrades");
    if (!rawUpgrades) throw new RequestError(problems);
    upgradesSha256 = sha256(rawUpgrades);
    if (upgradesSha256 !== req.upgrades_sha256) throw new RequestError([`upgrades: SHA-256 mismatch for ${UPGRADES_PATH} (expected ${req.upgrades_sha256}, found ${upgradesSha256})`]);
    upgrades = validateUpgrades(rawUpgrades.toString("utf8"), root, steps.map((s) => s.file));
  }

  const status = readRepoFile(root, "supabase/status.sql", problems, "post_check");
  if (status) for (const p of lintSql(status.toString("utf8"))) problems.push(`post_check: ${p}`);
  if (problems.length) throw new RequestError(problems);

  return {
    action: req.action,
    requestId: req.request_id,
    reason: req.reason.trim(),
    planSha256: planSha,
    steps,
    upgrades,
    upgradesSha256,
    statusSha256: sha256(status),
  };
}

const appendFileSafe = (file, text) => { if (file) fs.appendFileSync(file, text); };

async function main(argv = process.argv, env = process.env) {
  const requestPath = argv[2] || "supabase/deploy/production-request.json";
  const root = process.cwd();
  try {
    const raw = readRepoFile(root, requestPath, [], "request");
    if (!raw) throw new RequestError([`request: ${requestPath} not found`]);
    const result = validateProductionRequest(raw.toString("utf8"), root);

    if (env.GITHUB_ACTIONS === "true" || env.MIGRATION_CHECK_ENVIRONMENT === "1") {
      await checkEnvironmentProtection({
        apiUrl: env.GITHUB_API_URL || "https://api.github.com",
        repository: env.GITHUB_REPOSITORY,
        environment: ENVIRONMENT,
        branch: env.GITHUB_REF_NAME,
        token: env.GITHUB_TOKEN,
      });
    }

    const commit = env.GITHUB_SHA || "local";
    appendFileSafe(env.GITHUB_OUTPUT, [
      `action=${result.action}`,
      `plan_sha256=${result.planSha256}`,
      `status_sha256=${result.statusSha256}`,
      `upgrades_sha256=${result.upgradesSha256}`,
      `request_id=${result.requestId}`,
      "",
    ].join("\n"));
    const what = {
      preflight: "read-only check: connection and EMPTY database; nothing is written",
      setup: `apply the ${result.steps.length} files below, in order, to the EMPTY Production database; then read-only status check`,
      status: "read-only status check; nothing is written",
      upgrade: `apply the ${result.upgrades.length} migration(s) below, in order, to the ALREADY SET UP Production database (read-only status check before and after); nothing else`,
    }[result.action];
    appendFileSafe(env.GITHUB_STEP_SUMMARY, [
      "### Production database request — validated",
      "",
      "| Field | Value |",
      "|---|---|",
      `| Request | \`${result.requestId}\` |`,
      `| Action | **${result.action}**: ${what} |`,
      `| Reason | ${result.reason.replace(/\|/g, "/")} |`,
      `| Plan | \`${PLAN_PATH}\` (SHA-256 \`${result.planSha256}\`) |`,
      ...(result.action === "upgrade" ? [`| Upgrades | \`${UPGRADES_PATH}\` (SHA-256 \`${result.upgradesSha256}\`) |`] : []),
      `| Commit | \`${commit}\` |`,
      `| Branch | \`${env.GITHUB_REF_NAME || "local"}\` |`,
      "",
      ...(result.action === "setup" ? ["| # | File | SHA-256 |", "|---|---|---|", ...result.steps.map((s, i) => `| ${i + 1} | \`${s.file}\` | \`${s.sha256}\` |`), ""] : []),
      ...(result.action === "upgrade" ? ["| # | Migration | SHA-256 |", "|---|---|---|", ...result.upgrades.map((s, i) => `| ${i + 1} | \`${s.file}\` | \`${s.sha256}\` |`), ""] : []),
      "Excluded: migration 14 (CRM) and cron.sql. Waiting for approval of the `supabase-production` environment before connecting to the database.",
      "",
    ].join("\n"));
    console.log(`Request ${result.requestId}: action ${result.action}, plan sha256 ${result.planSha256} (${result.steps.length} files, migration 14 excluded)`
      + (result.action === "upgrade" ? `, upgrades sha256 ${result.upgradesSha256} (${result.upgrades.map((u) => u.file).join(", ")})` : "")
      + ` at commit ${commit} — valid.`);
    return 0;
  } catch (error) {
    const problems = error instanceof RequestError ? error.problems : [String(error && error.message)];
    console.error("Production request REJECTED — nothing will be executed:");
    for (const p of problems) console.error(`  - ${p}`);
    appendFileSafe(env.GITHUB_STEP_SUMMARY, ["### Production database request — rejected", "", ...problems.map((p) => `- ${p}`), ""].join("\n"));
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code));
}

module.exports = { validateProductionRequest, validatePlan, validateUpgrades, expectedPlanFiles, main, ENVIRONMENT, PLAN_PATH, UPGRADES_PATH, EXCLUDED_MIGRATION, AFTER_SETUP_MIGRATIONS };
