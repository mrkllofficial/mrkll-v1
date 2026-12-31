#!/usr/bin/env bash
# Tests scripts/migrations/apply-production.sh against a throw-away local
# PostgreSQL that looks like a NEW Supabase project from the client side:
# TCP + SCRAM password, pooler-style user "postgres.<ref>", a pooler host
# name resolved to 127.0.0.1 (PGHOSTADDR), the Supabase roles and default
# privileges, and an empty schema public. Never touches Supabase.
#
#   bash scripts/test-production-runner.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
PORT=5432   # the runner only accepts 5432/6543, like Supabase
WORK="$(mktemp -d)"
chmod 755 "$WORK"
RUN_AS=()
if [ "$(id -u)" = "0" ]; then chown postgres "$WORK"; RUN_AS=(runuser -u postgres --); fi
cleanup() { "${RUN_AS[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

if (exec 3<>/dev/tcp/127.0.0.1/$PORT) 2>/dev/null; then echo "port $PORT is busy; stop the local PostgreSQL first"; exit 2; fi

REF="qrstuvwxyzabcdefghij"                       # fake project ref (20 letters)
HOST="aws-0-eu-west-3.pooler.supabase.com"       # never resolved: PGHOSTADDR is used
USER_NAME="postgres.$REF"
PASSWORD="Local-Test-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"

"${RUN_AS[@]}" "$PGBIN/initdb" -D "$WORK/data" -U postgres -A trust --no-locale -E UTF8 --auth-host=scram-sha-256 >/dev/null
cat > "$WORK/data/pg_hba.conf" <<EOF
local all postgres trust
host  all all 127.0.0.1/32 scram-sha-256
EOF
"${RUN_AS[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -l "$WORK/log" -w start \
  -o "-p $PORT -k $WORK -c listen_addresses=127.0.0.1 -c timezone=UTC -c password_encryption=scram-sha-256" >/dev/null

ADMIN=("$PGBIN/psql" -h "$WORK" -p "$PORT" -U postgres -v ON_ERROR_STOP=1 -q -X)
"${ADMIN[@]}" -d postgres -f "$ROOT/supabase/tests/supabase_roles.sql" >/dev/null 2>&1 || true
"${ADMIN[@]}" -d postgres -c "create role \"$USER_NAME\" login nosuperuser password '$PASSWORD'; grant anon, authenticated, service_role to \"$USER_NAME\";" >/dev/null
for db in production broken staginglike; do
  "${ADMIN[@]}" -d postgres -c "create database $db" >/dev/null
  "${ADMIN[@]}" -d $db -c "grant usage, create on schema public to \"$USER_NAME\";
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;" >/dev/null
done
# A database that already holds data (as Staging does): one table in public.
"${ADMIN[@]}" -d staginglike -c "create table public.bookings (id int); insert into public.bookings values (1);" >/dev/null

# The runner works on a copy of the repository files it needs, so one test
# can tamper with a file without touching the working tree.
REPO="$WORK/repo"
mkdir -p "$REPO/scripts"
cp -R "$ROOT/supabase" "$REPO/supabase"
cp -R "$ROOT/scripts/migrations" "$REPO/scripts/migrations"
chmod -R a+rX "$REPO"
PLAN_SHA="$(sha256sum "$REPO/supabase/deploy/production-plan.json" | cut -d' ' -f1)"
STATUS_SHA="$(sha256sum "$REPO/supabase/status.sql" | cut -d' ' -f1)"
UPGRADES_SHA="$(sha256sum "$REPO/supabase/deploy/production-upgrades.json" | cut -d' ' -f1)"

pass() { echo "  ok - $1"; }
check() { local label="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$label"; else fail "$label"; fi; }
fail() { echo "  FAIL - $1"; echo "----- output -----"; cat "$WORK/out" 2>/dev/null; exit 1; }

run() { # overrides...
  : > "$WORK/summary"
  (
    cd "$REPO"
    env -i PATH="$PGBIN:$PATH" HOME="$WORK" \
      MIGRATION_TEST_MODE=1 PGHOSTADDR=127.0.0.1 GITHUB_STEP_SUMMARY="$WORK/summary" GITHUB_SHA=test-commit \
      PRODUCTION_ACTION=setup PLAN_SHA256="$PLAN_SHA" STATUS_SHA256="$STATUS_SHA" UPGRADES_SHA256="$UPGRADES_SHA" \
      PRODUCTION_PROJECT_REF="$REF" PRODUCTION_DB_HOST="$HOST" PRODUCTION_DB_PORT="$PORT" PRODUCTION_DB_NAME=production \
      PRODUCTION_DB_USER="$USER_NAME" PRODUCTION_DB_PASSWORD="$PASSWORD" PRODUCTION_DB_SSLMODE=disable \
      "$@" bash scripts/migrations/apply-production.sh
  ) > "$WORK/out" 2>&1
}
no_leaks() {
  local text; text="$(grep -hv '^::add-mask::' "$WORK/out" "$WORK/summary" || true)"
  for secret in "$PASSWORD" "$HOST" "$USER_NAME" "$REF" "127.0.0.1"; do
    if printf '%s' "$text" | grep -qF -- "$secret"; then fail "$1: leaked '$secret'"; fi
  done
  pass "$1: no password, host, user, project ref or IP in logs"
}
tables() { # same count as the runner's preflight: tables, views, foreign tables
  "${ADMIN[@]}" -d "$1" -At -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')"
}

echo "== 1. Preflight on the new, empty project: read-only"
run PRODUCTION_ACTION=preflight || fail "preflight failed"
check "preflight OK" grep -q "RESULT: preflight OK — nothing was written." "$WORK/out"
check "empty schema reported" grep -q "tables in public|0" "$WORK/out"
check "nothing written" test "$(tables production)" = "0"
check "summary: preflight OK" grep -q "Production database — preflight OK" "$WORK/summary"
no_leaks "preflight"

echo "== 2. Setup: the whole plan, then the status check"
run || fail "setup failed"
check "16 files applied in order" grep -q "=== \[16/16\] supabase/holidays.sql ===" "$WORK/out"
check "migration 15 applied (step 14)" grep -q "=== \[14/16\] supabase/migrations/20261224000000_mix_bundle_prices.sql ===" "$WORK/out"
check "migration 14 never run" bash -c "! grep -q inquiries_clients '$WORK/out'"
check "result OK" grep -q "RESULT: setup OK" "$WORK/out"
check "status: Recording at the setup plan (migration 16 next)" grep -q "^18|.*|MIGRATION 13 (apply 20261230000000_launch_prices.sql)|starter=6489 pro=11989 legend=16989" "$WORK/out"
check "status: Mix & Master at the setup plan (migration 16 next)" grep -q "^22|.*|MIGRATION 15 (apply 20261230000000_launch_prices.sql)|mix-bv=8989 mix-stems=14389 master=4989 mixmaster-bv=12989 mixmaster-stems=17989" "$WORK/out"
check "status: migration 14 NOT APPLIED" grep -q "^26|.*|NOT APPLIED|" "$WORK/out"
check "status: security OK" grep -q "^5|security: anon/authenticated have no table access|OK|" "$WORK/out"
check "summary: setup OK" grep -q "Production database — setup OK" "$WORK/summary"
check "database: no CRM table" test "$("${ADMIN[@]}" -d production -At -c "select count(*) from pg_tables where schemaname = 'public' and tablename in ('inquiries', 'clients', 'client_notes', 'inquiry_emails')")" = "0"
check "database: no cron job table touched" test "$("${ADMIN[@]}" -d production -At -c "select count(*) from pg_extension where extname = 'pg_cron'")" = "0"
check "database: no booking, request or order" test "$("${ADMIN[@]}" -d production -At -c "select (select count(*) from public.bookings) + (select count(*) from public.booking_requests) + (select count(*) from public.mix_orders)")" = "0"
check "database: every public table has RLS" test "$("${ADMIN[@]}" -d production -At -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity")" = "0"
no_leaks "setup"
applied="$(tables production)"

echo "== 3. Setup again: refused, nothing changes"
before="$("${ADMIN[@]}" -d production -At -c "select md5(string_agg(id || price_cents, ',' order by id)) from public.packages")"
if run; then fail "second setup accepted"; fi
check "refused: database not empty" grep -q "the database is NOT empty ($applied tables in schema public)" "$WORK/out"
check "nothing applied" bash -c "! grep -q '=== \[1/16\]' '$WORK/out'"
check "data unchanged" test "$("${ADMIN[@]}" -d production -At -c "select md5(string_agg(id || price_cents, ',' order by id)) from public.packages")" = "$before"

echo "== 4. A database that already holds data (Staging-like): refused before anything runs"
if run PRODUCTION_DB_NAME=staginglike; then fail "setup on a non-empty database accepted"; fi
check "refused: not empty" grep -q "the database is NOT empty (1 tables in schema public)" "$WORK/out"
check "its data untouched" test "$("${ADMIN[@]}" -d staginglike -At -c "select count(*) from public.bookings")" = "1"
check "no MRKLL object created" test "$(tables staginglike)" = "1"

echo "== 5. Status (read-only) on the configured database"
if run PRODUCTION_ACTION=status; then fail "status accepted the prices before migration 16"; fi
check "status names migration 16 as missing" grep -q "row 18: expected CATALOGUE, found MIGRATION 13 (apply 20261230000000_launch_prices.sql)" "$WORK/out"
check "status: nothing written" test "$("${ADMIN[@]}" -d production -At -c "select string_agg(id || '=' || price_cents, ',' order by id) from public.packages where id in ('starter','pro','legend')")" = "legend=16989,pro=11989,starter=6489"

echo "== 5a. Upgrade (migration 16): refused on an empty or a foreign database, then applied once"
prices() { "${ADMIN[@]}" -d "$1" -At -c "select string_agg(id || '=' || price_cents, ',' order by id) from public.packages where id in ('starter','pro','legend')"; }
if run PRODUCTION_ACTION=upgrade PRODUCTION_DB_NAME=broken; then fail "upgrade on an empty database accepted"; fi
check "refused: empty database" grep -q "the database is EMPTY: an upgrade runs only on the set-up Production database" "$WORK/out"
check "empty database: nothing created" test "$(tables broken)" = "0"
if run PRODUCTION_ACTION=upgrade PRODUCTION_DB_NAME=staginglike; then fail "upgrade on a foreign database accepted"; fi
check "refused before any change: not the MRKLL setup" grep -q "upgrade REFUSED before any change: the status check could not run on this database (not the MRKLL setup?)" "$WORK/out"
check "foreign database untouched" test "$("${ADMIN[@]}" -d staginglike -At -c "select count(*) from public.bookings")/$(tables staginglike)" = "1/1"
if run PRODUCTION_ACTION=upgrade UPGRADES_SHA256=; then fail "upgrade without the upgrades hash accepted"; fi
check "refused: upgrades hash missing" grep -q "missing configuration: UPGRADES_SHA256" "$WORK/out"
if run PRODUCTION_ACTION=upgrade UPGRADES_SHA256="$(printf '0%.0s' {1..64})"; then fail "wrong upgrades hash accepted"; fi
check "refused: upgrades hash mismatch" grep -q "SHA-256 mismatch for supabase/deploy/production-upgrades.json" "$WORK/out"
check "nothing changed by the refusals" test "$(prices production)" = "legend=16989,pro=11989,starter=6489"
# A price adjusted by hand is never overwritten: refused by the status check before anything runs.
"${ADMIN[@]}" -d production -c "update public.packages set price_cents = 12500 where id = 'pro'" >/dev/null
if run PRODUCTION_ACTION=upgrade; then fail "upgrade over a hand-adjusted price accepted"; fi
check "refused: hand-adjusted price (row 18)" grep -q "row 18: expected one of: MIGRATION 13 (apply 20261230000000_launch_prices.sql); CATALOGUE; found UNEXPECTED" "$WORK/out"
check "the hand-adjusted price is kept" test "$(prices production)" = "legend=16989,pro=12500,starter=6489"
"${ADMIN[@]}" -d production -c "update public.packages set price_cents = 11989 where id = 'pro'" >/dev/null
run PRODUCTION_ACTION=upgrade || fail "upgrade failed"
check "upgrade: status before = the MRKLL setup" grep -q "Status before the upgrade: the expected MRKLL setup." "$WORK/out"
check "upgrade: migration 16 applied" grep -q "=== \[upgrade 1/1\] supabase/migrations/20261230000000_launch_prices.sql ===" "$WORK/out"
check "upgrade: nothing of the setup plan run again" bash -c "! grep -q '=== \[1/16\]' '$WORK/out'"
check "upgrade: result OK" grep -q "RESULT: upgrade OK" "$WORK/out"
check "upgrade: Recording at the launch prices" test "$(prices production)" = "legend=17900,pro=12900,starter=6900"
check "upgrade: Mix & Master at the launch prices" test "$("${ADMIN[@]}" -d production -At -c "select string_agg(id || '=' || gross_cents || '/' || net_cents, ',' order by id) from public.mix_services")" = "master=4900/4050,mix-bv=8900/7355,mix-stems=14900/12314,mixmaster-bv=11900/9835,mixmaster-stems=17900/14793"
check "upgrade: no booking, request or order" test "$("${ADMIN[@]}" -d production -At -c "select (select count(*) from public.bookings) + (select count(*) from public.booking_requests) + (select count(*) from public.mix_orders)")" = "0"
check "upgrade: same tables as after the setup" test "$(tables production)" = "$applied"
check "upgrade: every public table still has RLS" test "$("${ADMIN[@]}" -d production -At -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity")" = "0"
check "upgrade: summary" grep -q "Production database — upgrade OK" "$WORK/summary"
no_leaks "upgrade"
stamp() { "${ADMIN[@]}" -d production -At -c "select md5(string_agg(id || price_cents || updated_at::text, ',' order by id)) from public.packages"; }
before="$(stamp)"
run PRODUCTION_ACTION=upgrade || fail "upgrade re-run failed"
check "upgrade re-run: OK, nothing changed" test "$(stamp)" = "$before"
run PRODUCTION_ACTION=status || fail "status failed"
check "status OK" grep -q "RESULT: status OK" "$WORK/out"
check "status: Recording catalogue" grep -q "^18|.*|CATALOGUE|starter=6900 pro=12900 legend=17900" "$WORK/out"
check "status: Mix & Master catalogue" grep -q "^22|.*|CATALOGUE|mix-bv=8900 mix-stems=14900 master=4900 mixmaster-bv=11900 mixmaster-stems=17900" "$WORK/out"
"${ADMIN[@]}" -d production -c "grant select on public.bookings to anon" >/dev/null
if run PRODUCTION_ACTION=status; then fail "exposed table not detected"; fi
check "status detects an exposed table" grep -q "row 5: expected OK, found EXPOSED" "$WORK/out"
"${ADMIN[@]}" -d production -c "revoke select on public.bookings from anon" >/dev/null
"${ADMIN[@]}" -d production -c "update public.mix_services set gross_cents = 15889, net_cents = 13131 where id = 'mixmaster-bv'" >/dev/null
if run PRODUCTION_ACTION=status; then fail "old bundle price not detected"; fi
check "status detects a price that is not the catalogue" grep -q "row 22: expected CATALOGUE" "$WORK/out"
"${ADMIN[@]}" -d production -c "update public.mix_services set gross_cents = 11900, net_cents = 9835 where id = 'mixmaster-bv'" >/dev/null
# An upgrade list with migration 14 or a setup file slipped in (hashes consistent): refused before connecting.
for bad in supabase/migrations/20261223000000_inquiries_clients.sql supabase/seed.sql; do
  node -e '
    const fs = require("fs"), c = require("crypto"), f = process.argv[1], r = process.argv[2], m = process.argv[3];
    const p = JSON.parse(fs.readFileSync(f, "utf8"));
    p.steps.unshift({ file: m, sha256: c.createHash("sha256").update(fs.readFileSync(r + "/" + m)).digest("hex") });
    fs.writeFileSync(f, JSON.stringify(p, null, 2) + "\n");
  ' "$REPO/supabase/deploy/production-upgrades.json" "$REPO" "$bad"
  if run PRODUCTION_ACTION=upgrade UPGRADES_SHA256="$(sha256sum "$REPO/supabase/deploy/production-upgrades.json" | cut -d' ' -f1)"; then fail "upgrade list with $bad accepted"; fi
  case "$bad" in
    *inquiries*) check "upgrade list: migration 14 refused" grep -q "migration 14 (CRM) is excluded from Production" "$WORK/out" ;;
    *) check "upgrade list: a non-migration file refused" grep -q "file not allowed as an upgrade: supabase/seed.sql" "$WORK/out" ;;
  esac
  cp "$ROOT/supabase/deploy/production-upgrades.json" "$REPO/supabase/deploy/"
done
check "refused upgrade lists changed nothing" test "$(prices production)" = "legend=17900,pro=12900,starter=6900"

echo "== 6. A failing file stops the setup at that file"
sed -i 's/^begin;$/begin; select 1 \/ 0;/' "$REPO/supabase/migrations/20261224000000_mix_bundle_prices.sql"
node -e '
  const fs = require("fs"), c = require("crypto"), f = process.argv[1];
  const p = JSON.parse(fs.readFileSync(f, "utf8"));
  for (const s of p.steps) s.sha256 = c.createHash("sha256").update(fs.readFileSync(process.argv[2] + "/" + s.file)).digest("hex");
  fs.writeFileSync(f, JSON.stringify(p, null, 2) + "\n");
' "$REPO/supabase/deploy/production-plan.json" "$REPO"
BROKEN_PLAN_SHA="$(sha256sum "$REPO/supabase/deploy/production-plan.json" | cut -d' ' -f1)"
if run PRODUCTION_DB_NAME=broken PLAN_SHA256="$BROKEN_PLAN_SHA"; then fail "broken file accepted"; fi
check "stopped at step 14" grep -q "RESULT: STOPPED at 14/16 (supabase/migrations/20261224000000_mix_bundle_prices.sql)" "$WORK/out"
check "reports what is already applied" grep -q "Already applied: files 1-13" "$WORK/out"
check "seed not run after the failure" test "$("${ADMIN[@]}" -d broken -At -c "select count(*) from public.packages")" = "0"
check "the failed file changed nothing" test "$("${ADMIN[@]}" -d broken -At -c "select gross_cents from public.mix_services where id = 'mixmaster-bv'")" = "15889"
cp "$ROOT/supabase/migrations/20261224000000_mix_bundle_prices.sql" "$REPO/supabase/migrations/"
cp "$ROOT/supabase/deploy/production-plan.json" "$REPO/supabase/deploy/"
no_leaks "stopped setup"

echo "== 7. Refused before connecting"
expect_refused() { # message, overrides...
  local msg="$1"; shift
  if run "$@"; then fail "accepted: $*"; fi
  grep -qF -- "$msg" "$WORK/out" || fail "expected '$msg' for: $*"
  pass "refused: $msg"
}
expect_refused "SHA-256 mismatch for supabase/deploy/production-plan.json" PLAN_SHA256="$(printf '0%.0s' {1..64})"
expect_refused "SHA-256 mismatch for supabase/status.sql" STATUS_SHA256="$(printf '0%.0s' {1..64})"
expect_refused "unknown action" PRODUCTION_ACTION=drop
expect_refused "PRODUCTION_DB_USER must be postgres.<PRODUCTION_PROJECT_REF>" PRODUCTION_DB_USER="postgres.zyxwvutsrqponmlkjihg"
expect_refused "not a Supabase pooler host" PRODUCTION_DB_HOST="db.example.com"
expect_refused "not a Supabase project ref" PRODUCTION_PROJECT_REF="prod"
expect_refused "PRODUCTION_DB_PORT must be" PRODUCTION_DB_PORT=15432
expect_refused "PRODUCTION_DB_SSLMODE must be" PRODUCTION_DB_SSLMODE=prefer
expect_refused "sslmode=disable is only allowed in local tests" MIGRATION_TEST_MODE=0
expect_refused "missing configuration: PRODUCTION_DB_PASSWORD" PRODUCTION_DB_PASSWORD=
# migration 14 slipped into the plan (hashes consistent): refused
node -e '
  const fs = require("fs"), c = require("crypto"), f = process.argv[1], r = process.argv[2];
  const p = JSON.parse(fs.readFileSync(f, "utf8")); const m = "supabase/migrations/20261223000000_inquiries_clients.sql";
  p.steps.splice(13, 0, { file: m, sha256: c.createHash("sha256").update(fs.readFileSync(r + "/" + m)).digest("hex") });
  fs.writeFileSync(f, JSON.stringify(p, null, 2) + "\n");
' "$REPO/supabase/deploy/production-plan.json" "$REPO"
expect_refused "migration 14 (CRM) is excluded from Production" PLAN_SHA256="$(sha256sum "$REPO/supabase/deploy/production-plan.json" | cut -d' ' -f1)"
cp "$ROOT/supabase/deploy/production-plan.json" "$REPO/supabase/deploy/"
no_leaks "refusals"

echo "== 8. In GitHub Actions: host, user and ref are masked; sslmode=disable refused"
if run GITHUB_ACTIONS=true; then fail "sslmode=disable accepted in Actions"; fi
for v in "$HOST" "$USER_NAME" "$REF"; do grep -qxF "::add-mask::$v" "$WORK/out" || fail "missing add-mask for a value"; done
pass "::add-mask:: emitted for host, user and project ref"

echo "== 9. Wrong password: connection failure, nothing leaked"
if run PRODUCTION_ACTION=preflight PRODUCTION_DB_PASSWORD="wrong-$PASSWORD"; then fail "wrong password accepted"; fi
check "reported as connection failure" grep -q "connection failed" "$WORK/out"
if grep -qF "wrong-$PASSWORD" "$WORK/out" "$WORK/summary"; then fail "wrong password leaked"; fi
no_leaks "wrong password"

echo
echo "PRODUCTION RUNNER TESTS PASSED"
