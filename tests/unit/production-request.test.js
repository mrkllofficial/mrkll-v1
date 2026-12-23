"use strict";

// The Production database request and plan (scripts/migrations/
// validate-production.js): migrations 1-13 and 15, seed and holidays, in
// order, with their exact hashes; migration 14 (CRM) and cron.sql never;
// a protected supabase-production environment; complete separation from
// the Staging workflow.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const {
  validateProductionRequest, expectedPlanFiles, main, ENVIRONMENT, PLAN_PATH, EXCLUDED_MIGRATION,
} = require("../../scripts/migrations/validate-production");
const { validateRequest } = require("../../scripts/migrations/validate-request");

const ROOT = path.join(__dirname, "../..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const PLAN = JSON.parse(read(PLAN_PATH));
const PLAN_SHA = sha(fs.readFileSync(path.join(ROOT, PLAN_PATH)));
const request = (over = {}) => JSON.stringify({
  version: 1, target: "production", action: "setup", plan_sha256: PLAN_SHA,
  request_id: "production-setup-1", reason: "Set up the new Production database", ...over,
});
const rejects = (raw, re, root = ROOT) => assert.throws(() => validateProductionRequest(raw, root), (e) => {
  assert.match(e.problems.join("\n"), re);
  return true;
});

test("plan: migrations 1-13 and 15, then seed and holidays — every hash matches the reviewed file", () => {
  assert.deepEqual(PLAN.steps.map((s) => s.file), [
    "supabase/migrations/20261110000000_booking_system.sql",
    "supabase/migrations/20261111000000_closed_days.sql",
    "supabase/migrations/20261112000000_webhook.sql",
    "supabase/migrations/20261213000000_occupancy.sql",
    "supabase/migrations/20261214000000_agenda.sql",
    "supabase/migrations/20261215000000_mix_orders.sql",
    "supabase/migrations/20261216000000_mix_portal.sql",
    "supabase/migrations/20261217000000_final_prices.sql",
    "supabase/migrations/20261218000000_booking_requests.sql",
    "supabase/migrations/20261219000000_mix_manual_orders.sql",
    "supabase/migrations/20261220000000_vat_inclusive_89.sql",
    "supabase/migrations/20261221000000_final_catalogue.sql",
    "supabase/migrations/20261222000000_recording_progressive_prices.sql",
    "supabase/migrations/20261224000000_mix_bundle_prices.sql",
    "supabase/seed.sql",
    "supabase/holidays.sql",
  ]);
  assert.deepEqual(PLAN.steps.map((s) => s.file), expectedPlanFiles(ROOT));
  for (const s of PLAN.steps) assert.equal(s.sha256, sha(fs.readFileSync(path.join(ROOT, s.file))), s.file);
  assert.ok(!JSON.stringify(PLAN.steps).includes("inquiries_clients"), "migration 14 is not a step");
  assert.ok(!JSON.stringify(PLAN.steps).includes("cron.sql"), "cron.sql is not a step");
  assert.deepEqual(PLAN.excluded.map((e) => e.file), [EXCLUDED_MIGRATION, "supabase/cron.sql"]);
  const result = validateProductionRequest(request(), ROOT);
  assert.equal(result.steps.length, 16);
  assert.equal(result.action, "setup");
});

test("docs/production-setup.md lists the same files and hashes, in the same order", () => {
  const doc = read("docs/production-setup.md");
  const rows = [...doc.matchAll(/^\| (\d+) \| (supabase\/\S+)[^|]*\| ([0-9a-f]{64}) \|$/gm)].map((m) => [Number(m[1]), m[2], m[3]]);
  assert.deepEqual(rows.slice(0, 16), PLAN.steps.map((s, i) => [i + 1, s.file, s.sha256]));
  assert.match(doc, /production-plan\.json/);
});

test("the example request is valid and only runs the read-only preflight", () => {
  const raw = read("supabase/deploy/production-request.example.json");
  const result = validateProductionRequest(raw, ROOT);
  assert.equal(result.action, "preflight");
  assert.ok(!fs.existsSync(path.join(ROOT, "supabase/deploy/production-request.json")),
    "the real request file is pushed only after MRKLL's go-ahead (it starts the workflow)");
});

test("request: wrong target, action, fields or plan hash are refused before any database access", () => {
  rejects(request({ target: "staging" }), /"target" must be "production"/);
  rejects(request({ action: "drop" }), /"action" must be "preflight", "setup" or "status"/);
  rejects(request({ file: "supabase/migrations/20261223000000_inquiries_clients.sql" }), /unknown field "file"/);
  rejects(request({ sql: "drop table x" }), /unknown field "sql"/);
  rejects(request({ plan_sha256: "0".repeat(64) }), /SHA-256 mismatch for supabase\/deploy\/production-plan\.json/);
  rejects(request({ request_id: "../x" }), /"request_id"/);
  rejects(request({ reason: "a\nb" }), /"reason"/);
  rejects("not json", /not valid JSON/);
});

// A copy of the files the validator reads, to try altered plans.
function sandbox(mutate) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mrkll-prod-"));
  fs.cpSync(path.join(ROOT, "supabase"), path.join(tmp, "supabase"), { recursive: true });
  const planFile = path.join(tmp, PLAN_PATH);
  const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  mutate(plan, tmp);
  fs.writeFileSync(planFile, JSON.stringify(plan, null, 2) + "\n");
  return { tmp, planSha: sha(fs.readFileSync(planFile)) };
}
const stepOf = (tmp, file) => ({ file, sha256: sha(fs.readFileSync(path.join(tmp, file))) });

test("plan: migration 14, cron, staging files, a missing or reordered step are refused", () => {
  const cases = [
    [(p, t) => p.steps.splice(13, 0, stepOf(t, EXCLUDED_MIGRATION)), /migration 14 \(CRM\) is excluded from Production/],
    [(p, t) => p.steps.push(stepOf(t, "supabase/cron.sql")), /steps must be exactly/],
    [(p, t) => p.steps.push(stepOf(t, "supabase/maintenance/" + fs.readdirSync(path.join(t, "supabase/maintenance"))[0])), /steps must be exactly/],
    [(p) => p.steps.splice(13, 1), /steps must be exactly/],
    [(p) => { [p.steps[0], p.steps[1]] = [p.steps[1], p.steps[0]]; }, /steps must be exactly/],
    [(p) => { p.steps[3].sha256 = "0".repeat(64); }, /SHA-256 mismatch for supabase\/migrations\/20261213000000_occupancy\.sql/],
    [(p) => { p.steps[0].extra = 1; }, /only "file" and "sha256"/],
    [(p) => { p.target = "staging"; }, /"target": "production"/],
  ];
  for (const [mutate, re] of cases) {
    const { tmp, planSha } = sandbox(mutate);
    try {
      rejects(request({ plan_sha256: planSha }), re, tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("plan: a file changed after review is refused even when the plan is consistent with it", () => {
  const { tmp } = sandbox(() => {});
  try {
    fs.appendFileSync(path.join(tmp, "supabase/seed.sql"), "\n-- changed\n");
    const planSha = sha(fs.readFileSync(path.join(tmp, PLAN_PATH)));
    rejects(request({ plan_sha256: planSha }), /SHA-256 mismatch for supabase\/seed\.sql/, tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the Staging validator refuses a Production request", () => {
  assert.throws(() => validateRequest(JSON.stringify({
    version: 1, target: "production", file: "supabase/seed.sql", sha256: "0".repeat(64), request_id: "x", reason: "abc",
  }), ROOT), /"target" must be "staging"/);
});

test("main: outputs for the apply job; the supabase-production environment is checked in Actions", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mrkll-prod-out-"));
  const out = path.join(tmp, "out");
  const sum = path.join(tmp, "sum");
  const req = path.join(tmp, "req.json");
  fs.writeFileSync(req, request());
  const cwd = process.cwd();
  try {
    process.chdir(ROOT);
    assert.equal(await main(["node", "x", path.relative(ROOT, req)], { GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum }), 1,
      "a request outside the repository is refused");
    const inside = "supabase/deploy/.test-production-request.json";
    fs.writeFileSync(path.join(ROOT, inside), request());
    try {
      assert.equal(await main(["node", "x", inside], { GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum }), 0);
    } finally {
      fs.rmSync(path.join(ROOT, inside), { force: true });
    }
  } finally {
    process.chdir(cwd);
  }
  const outputs = fs.readFileSync(out, "utf8");
  assert.match(outputs, /^action=setup$/m);
  assert.match(outputs, new RegExp(`^plan_sha256=${PLAN_SHA}$`, "m"));
  assert.match(outputs, /^status_sha256=[0-9a-f]{64}$/m);
  const summary = fs.readFileSync(sum, "utf8");
  assert.match(summary, /Waiting for approval of the `supabase-production` environment/);
  assert.match(summary, /\| 14 \| `supabase\/migrations\/20261224000000_mix_bundle_prices\.sql` \|/);
  assert.match(summary, /Excluded: migration 14 \(CRM\) and cron\.sql/);
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(ENVIRONMENT, "supabase-production");
});

test("workflows: Production and Staging are fully separate", () => {
  const prod = read(".github/workflows/supabase-production-setup.yml");
  const staging = read(".github/workflows/supabase-staging-migration.yml");
  // Production: own trigger file, own environment, own secrets, own scripts.
  assert.match(prod, /paths:\n\s+- supabase\/deploy\/production-request\.json\n/);
  assert.match(prod, /environment:\n\s+name: supabase-production\n/);
  assert.match(prod, /node scripts\/migrations\/validate-production\.js supabase\/deploy\/production-request\.json/);
  assert.match(prod, /run: bash scripts\/migrations\/apply-production\.sh/);
  assert.doesNotMatch(prod, /supabase-staging|STAGING_|staging-request/);
  for (const name of ["PROJECT_REF", "DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD"]) {
    assert.match(prod, new RegExp(`PRODUCTION_${name}: \\$\\{\\{ secrets\\.PRODUCTION_${name} \\}\\}`), `${name} read from a secret`);
  }
  assert.doesNotMatch(prod, /vars\./, "no plain variables (they would be printed in the log)");
  assert.match(prod, /^permissions: \{\}$/m);
  assert.match(prod, /branches:\n\s+- claude\/elegant-hawking-oukftc\n/);
  assert.doesNotMatch(prod, /workflow_dispatch|pull_request|schedule/);
  // Staging never touches Production.
  assert.doesNotMatch(staging, /production|PRODUCTION/);
  assert.match(staging, /name: supabase-staging/);
  const applyProd = read("scripts/migrations/apply-production.sh");
  assert.doesNotMatch(applyProd, /STAGING_/);
  assert.match(applyProd, /the database is NOT empty/);
});
