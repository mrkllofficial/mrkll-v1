#!/usr/bin/env bash
# Tests scripts/migrations/apply.sh against a throw-away local PostgreSQL
# that looks like Supabase from the client side: TCP + SCRAM password,
# pooler-style user "postgres.<ref>", a pooler host name resolved to
# 127.0.0.1 (PGHOSTADDR), Supabase roles and default privileges, and
# migration 1 from commit 199b81c already applied (the real staging state).
# Never touches Supabase.
#
#   bash scripts/test-migration-runner.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
PORT=5432   # the runner only accepts 5432/6543, like Supabase
WORK="$(mktemp -d)"
RUN_AS=()
if [ "$(id -u)" = "0" ]; then chown postgres "$WORK"; RUN_AS=(runuser -u postgres --); fi
cleanup() { "${RUN_AS[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

if (exec 3<>/dev/tcp/127.0.0.1/$PORT) 2>/dev/null; then echo "port $PORT is busy; stop the local PostgreSQL first"; exit 2; fi

REF="abcdefghijklmnopqrst"                       # fake project ref (20 letters)
HOST="aws-0-eu-central-1.pooler.supabase.com"    # never resolved: PGHOSTADDR is used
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
for db in staging fresh; do
  "${ADMIN[@]}" -d postgres -c "create database $db" >/dev/null
done
"${ADMIN[@]}" -d postgres -f "$ROOT/supabase/tests/supabase_roles.sql" >/dev/null 2>&1 || true
"${ADMIN[@]}" -d postgres -c "create role \"$USER_NAME\" login nosuperuser password '$PASSWORD'; grant anon, authenticated, service_role to \"$USER_NAME\";" >/dev/null
for db in staging fresh; do
  "${ADMIN[@]}" -d $db -c "grant usage, create on schema public to \"$USER_NAME\";
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;" >/dev/null
done
# staging state: migration 1 from 199b81c applied (as the editor did)
git -C "$ROOT" show 199b81c:supabase/migrations/20261110000000_booking_system.sql > "$WORK/m1.sql"
chmod 644 "$WORK/m1.sql"
PGPASSWORD="$PASSWORD" "$PGBIN/psql" "host=127.0.0.1 port=$PORT dbname=staging user=$USER_NAME sslmode=disable" -q -X -v ON_ERROR_STOP=1 -f "$WORK/m1.sql" >/dev/null

M2="supabase/migrations/20261111000000_closed_days.sql"
M2_SHA="$(sha256sum "$ROOT/$M2" | cut -d' ' -f1)"
STATUS_SHA="$(sha256sum "$ROOT/supabase/status.sql" | cut -d' ' -f1)"
VERIFY_SHA="$(sha256sum "$ROOT/supabase/verify.sql" | cut -d' ' -f1)"

pass() { echo "  ok - $1"; }
check() { local label="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$label"; else fail "$label"; fi; }
fail() { echo "  FAIL - $1"; echo "----- output -----"; cat "$WORK/out" 2>/dev/null; exit 1; }

# Runs apply.sh with the given overrides; output in $WORK/out, summary in $WORK/summary.
run() {
  : > "$WORK/summary"
  (
    cd "$ROOT"
    env -i PATH="$PGBIN:$PATH" HOME="$WORK" \
      MIGRATION_TEST_MODE=1 PGHOSTADDR=127.0.0.1 GITHUB_STEP_SUMMARY="$WORK/summary" GITHUB_SHA=test-commit \
      MIGRATION_FILE="$M2" MIGRATION_SHA256="$M2_SHA" \
      POST_CHECK_FILE="supabase/status.sql" POST_CHECK_SHA256="$STATUS_SHA" \
      STAGING_PROJECT_REF="$REF" STAGING_DB_HOST="$HOST" STAGING_DB_PORT="$PORT" STAGING_DB_NAME=staging \
      STAGING_DB_USER="$USER_NAME" STAGING_DB_PASSWORD="$PASSWORD" STAGING_DB_SSLMODE=disable \
      "$@" bash scripts/migrations/apply.sh
  ) > "$WORK/out" 2>&1
}

# Nothing sensitive may appear in output or summary (add-mask lines are
# GitHub commands consumed by the runner, checked separately).
no_leaks() {
  local text; text="$(grep -hv '^::add-mask::' "$WORK/out" "$WORK/summary" || true)"
  for secret in "$PASSWORD" "$HOST" "$USER_NAME" "$REF" "127.0.0.1"; do
    if printf '%s' "$text" | grep -qF -- "$secret"; then fail "$1: leaked '$secret'"; fi
  done
  pass "$1: no password, host, user, project ref or IP in logs"
}

echo "== 1. Apply migration 2 on the staging state (old migration 1 applied)"
run || fail "apply returned an error"
check "migration applied" grep -q "RESULT: \$\?.*applied\|RESULT: supabase/migrations/20261111000000_closed_days.sql applied." "$WORK/out"
check "file and SHA-256 logged" grep -q "SHA-256        : $M2_SHA (verified)" "$WORK/out"
check "commit logged" grep -q "Commit         : test-commit" "$WORK/out"
check "status.sql: migration 2 APPLIED" grep -qE "8 \| migration 2: closed days in availability +\| APPLIED" "$WORK/out"
check "status.sql: security OK" grep -qE "5 \| security: anon/authenticated have no table access +\| OK" "$WORK/out"
check "post-check OK" grep -q "RESULT: post-check OK" "$WORK/out"
check "job summary written" grep -q "Staging migration — applied" "$WORK/summary"
check "job summary has the SHA-256" grep -q "$M2_SHA" "$WORK/summary"
no_leaks "success"
replaced="$("${ADMIN[@]}" -d staging -At -c "select position('in_closure' in pg_get_functiondef('public.get_availability(text,date,date)'::regprocedure)) > 0")"
check "database: get_availability replaced" test "$replaced" = "t"

echo "== 2. Same request again (idempotent)"
run || fail "second run failed"
pass "re-run succeeds"

echo "== 3. Wrong password"
if run STAGING_DB_PASSWORD="wrong-$PASSWORD"; then fail "wrong password accepted"; fi
check "reported as connection failure" grep -q "connection failed" "$WORK/out"
check "summary says FAILED" grep -q "Staging migration — FAILED" "$WORK/summary"
no_leaks "wrong password"
if grep -qF "wrong-$PASSWORD" "$WORK/out" "$WORK/summary"; then fail "wrong password leaked"; fi

echo "== 4. SQL error -> rollback, database unchanged"
before="$("${ADMIN[@]}" -d fresh -At -c "select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'")"
if run STAGING_DB_NAME=fresh; then fail "migration 2 on an empty database succeeded"; fi
check "migration guard message shown" grep -q "Run migration 20261110000000_booking_system.sql first" "$WORK/out"
check "reported as rolled back" grep -q "SQL error: the transaction was rolled back" "$WORK/out"
after="$("${ADMIN[@]}" -d fresh -At -c "select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'")"
check "no object created ($after functions in public)" test "$before" = "$after"
no_leaks "sql error"

echo "== 5. Refused before connecting"
expect_refused() { # message, overrides...
  local msg="$1"; shift
  if run "$@"; then fail "accepted: $*"; fi
  grep -qF -- "$msg" "$WORK/out" || fail "expected '$msg' for: $*"
  pass "refused: $msg"
}
expect_refused "SHA-256 mismatch" MIGRATION_SHA256="$(printf '0%.0s' {1..64})"
expect_refused "file not allowed" MIGRATION_FILE="supabase/status.sql"
expect_refused "file not allowed" MIGRATION_FILE="../../etc/passwd"
expect_refused "post-check not allowed" POST_CHECK_FILE="supabase/seed.sql"
expect_refused "STAGING_DB_USER must be postgres.<STAGING_PROJECT_REF>" STAGING_DB_USER="postgres.zyxwvutsrqponmlkjihg"
expect_refused "not a Supabase pooler host" STAGING_DB_HOST="db.example.com"
expect_refused "not a Supabase pooler host" STAGING_DB_HOST="db.zyxwvutsrqponmlkjihg.supabase.co"
expect_refused "not a Supabase project ref" STAGING_PROJECT_REF="prod"
expect_refused "STAGING_DB_PORT must be" STAGING_DB_PORT=15432
expect_refused "STAGING_DB_SSLMODE must be" STAGING_DB_SSLMODE=prefer
expect_refused "sslmode=disable is only allowed in local tests" MIGRATION_TEST_MODE=0
expect_refused "missing configuration: STAGING_DB_PASSWORD" STAGING_DB_PASSWORD=
no_leaks "refusals"

echo "== 6. In GitHub Actions: host, user and ref are masked; sslmode=disable refused"
if run GITHUB_ACTIONS=true; then fail "sslmode=disable accepted in Actions"; fi
for v in "$HOST" "$USER_NAME" "$REF"; do grep -qxF "::add-mask::$v" "$WORK/out" || fail "missing add-mask for a value"; done
pass "::add-mask:: emitted for host, user and project ref"
check "no unencrypted connection from Actions" grep -q "sslmode=disable is only allowed in local tests" "$WORK/out"

echo "== 7. Post-check is read-only and detects problems"
if PGPASSWORD="$PASSWORD" "$PGBIN/psql" "host=127.0.0.1 port=$PORT dbname=staging user=$USER_NAME sslmode=disable" -X -q -v ON_ERROR_STOP=1 \
     -c "set default_transaction_read_only = on" -c "delete from public.bookings" >/dev/null 2>&1; then
  fail "write accepted in the post-check session settings"
fi
pass "a write in the post-check session is refused"
"${ADMIN[@]}" -d staging -c "grant select on public.bookings to anon" >/dev/null
if run; then fail "exposed table not detected"; fi
check "post-check failure (EXPOSED) makes the job fail" grep -q "post-check reports problems" "$WORK/out"
"${ADMIN[@]}" -d staging -c "revoke select on public.bookings from anon" >/dev/null
run POST_CHECK_FILE=supabase/verify.sql POST_CHECK_SHA256="$VERIFY_SHA" || true
check "verify.sql accepted as post-check" grep -q "RESULT: supabase/migrations/20261111000000_closed_days.sql applied." "$WORK/out"
check "verify.sql problems (setup incomplete) make the job fail" grep -qE "post-check reports problems|post-check failed" "$WORK/out"

echo "== 8. seed.sql through the workflow runner (first run only)"
SEED_SHA="$(sha256sum "$ROOT/supabase/seed.sql" | cut -d' ' -f1)"
as_user() { PGPASSWORD="$PASSWORD" "$PGBIN/psql" "host=127.0.0.1 port=$PORT dbname=$1 user=$USER_NAME sslmode=disable" -q -X -v ON_ERROR_STOP=1 "${@:2}"; }
config_snapshot() { # database -> fingerprint of every column of every row of the four configuration tables
  "${ADMIN[@]}" -d "$1" -At -c "select coalesce(md5(string_agg(x, '|' order by x)), 'empty') from (
    select 's:' || s::text as x from public.studio_settings s
    union all select 'o:' || o::text from public.opening_hours o
    union all select 'p:' || p::text from public.packages p
    union all select 't:' || t::text from public.package_start_times t) z"
}
config_counts() { "${ADMIN[@]}" -d "$1" -At -c "select (select count(*) from studio_settings)||'/'||(select count(*) from opening_hours)||'/'||(select count(*) from packages)||'/'||(select count(*) from package_start_times)"; }
# the real staging also has migration 3
as_user staging -f "$ROOT/supabase/migrations/20261112000000_webhook.sql" >/dev/null
check "staging state: configuration tables empty before the seed" test "$(config_counts staging)" = "0/0/0/0"

run MIGRATION_FILE=supabase/seed.sql MIGRATION_SHA256="$SEED_SHA" || fail "first seed run failed"
check "first run: seed applied" grep -q "RESULT: supabase/seed.sql applied." "$WORK/out"
check "first run: exactly two DELETE, both on 0 rows" test "$(grep -c '^DELETE ' "$WORK/out")-$(grep -c '^DELETE 0$' "$WORK/out")" = "2-2"
check "first run: inserts 1 + 6 + 3 + 12 rows" test "$(grep -E '^INSERT 0 [0-9]+$' "$WORK/out" | awk '{print $3}' | paste -sd, -)" = "1,6,3,12"
check "first run: status.sql seed row APPLIED" grep -qE "10 \| seed: settings / packages / start times +\| APPLIED" "$WORK/out"
check "first run: 1/6/3/12 rows in the database" test "$(config_counts staging)" = "1/6/3/12"
no_leaks "seed first run"

before="$(config_snapshot staging)"
if run MIGRATION_FILE=supabase/seed.sql MIGRATION_SHA256="$SEED_SHA"; then fail "second seed run was accepted"; fi
check "second run: refused by the guard" grep -q "already contain data: studio_settings, opening_hours, packages, package_start_times" "$WORK/out"
check "second run: reported as rolled back" grep -q "SQL error: the transaction was rolled back" "$WORK/out"
check "second run: configuration byte-for-byte unchanged" test "$(config_snapshot staging)" = "$before"
no_leaks "seed second run"

for db in seedfull seedpartial seedmissing seednomig; do
  "${ADMIN[@]}" -d postgres -c "create database $db" >/dev/null
  "${ADMIN[@]}" -d $db -c "grant usage, create on schema public to \"$USER_NAME\";" >/dev/null
  [ "$db" = seednomig ] || as_user $db -f "$WORK/m1.sql" >/dev/null
done
# a configuration changed by hand (different values, extra rows) + a booking
"${ADMIN[@]}" -d seedfull -c "
  insert into studio_settings (id, timezone, buffer_minutes, min_notice_hours, max_advance_days, checkout_expiry_minutes, hold_minutes, max_active_holds_per_ip)
    values (true, 'Europe/Madrid', 45, 12, 120, 30, 40, 5);
  insert into opening_hours values (2, '09:00', '18:00'), (7, '12:00', '16:00');
  insert into packages (id, name, duration_minutes, price_cents, currency, active, sort_order)
    values ('starter', 'Starter (manual)', 120, 15000, 'eur', false, 1), ('mixing', 'Mixing', 60, 9900, 'eur', true, 9);
  insert into package_start_times values ('starter', '09:00'), ('mixing', '11:00');
  insert into bookings (package_id, starts_at, status, source, customer_name)
    values ('mixing', ((current_date + 10) + time '11:00') at time zone 'Europe/Madrid', 'confirmed', 'admin', 'Kept');" >/dev/null
before="$(config_snapshot seedfull)"
if run MIGRATION_FILE=supabase/seed.sql MIGRATION_SHA256="$SEED_SHA" STAGING_DB_NAME=seedfull; then fail "seed over existing data was accepted"; fi
check "pre-existing configuration: seed refused" grep -q "already contain data" "$WORK/out"
check "pre-existing configuration: preserved byte-for-byte" test "$(config_snapshot seedfull)" = "$before"
check "pre-existing configuration: booking untouched" test "$("${ADMIN[@]}" -d seedfull -At -c "select count(*) from bookings where customer_name = 'Kept'")" = "1"

# a single row in one table is enough to stop the seed
"${ADMIN[@]}" -d seedpartial -c "insert into opening_hours values (1, '10:00', '20:00')" >/dev/null
if run MIGRATION_FILE=supabase/seed.sql MIGRATION_SHA256="$SEED_SHA" STAGING_DB_NAME=seedpartial; then fail "seed with one existing row was accepted"; fi
check "one existing row: refusal names only that table" grep -q "already contain data: opening_hours\. Nothing was changed" "$WORK/out"
check "one existing row: preserved, nothing inserted elsewhere" test "$(config_counts seedpartial)" = "0/1/0/0"
check "one existing row: its values unchanged" test "$("${ADMIN[@]}" -d seedpartial -At -c "select weekday || ' ' || closes_at from opening_hours")" = "1 20:00:00"

# the snapshot really detects a change in any column of any of the four tables
for change in \
  "update studio_settings set updated_at = updated_at + interval '1 second'" \
  "update opening_hours set closes_at = closes_at - interval '1 minute' where weekday = 2" \
  "update packages set updated_at = updated_at + interval '1 second' where id = 'mixing'" \
  "update packages set name = name || ' ' where id = 'mixing'" \
  "update package_start_times set start_time = '11:30' where package_id = 'mixing'"; do
  before="$(config_snapshot seedfull)"
  "${ADMIN[@]}" -d seedfull -c "$change" >/dev/null
  check "snapshot detects: $change" test "$(config_snapshot seedfull)" != "$before"
done

# missing tables: refused before any table is read, with the missing names in order
if run MIGRATION_FILE=supabase/seed.sql MIGRATION_SHA256="$SEED_SHA" STAGING_DB_NAME=seednomig; then fail "seed without migrations was accepted"; fi
check "no migrations: refused, all four tables named in order" \
  grep -q "Run the migrations before seed.sql (missing tables: studio_settings, opening_hours, packages, package_start_times)" "$WORK/out"
check "no migrations: reported as rolled back" grep -q "SQL error: the transaction was rolled back" "$WORK/out"
check "no migrations: nothing created" test "$("${ADMIN[@]}" -d seednomig -At -c "select count(*) from pg_tables where schemaname = 'public'")" = "0"
"${ADMIN[@]}" -d seedmissing -c "drop table opening_hours cascade" >/dev/null
if run MIGRATION_FILE=supabase/seed.sql MIGRATION_SHA256="$SEED_SHA" STAGING_DB_NAME=seedmissing; then fail "seed with a missing table was accepted"; fi
check "one table missing: refusal names only that table" grep -q "missing tables: opening_hours)\. Nothing was changed" "$WORK/out"
check "one table missing: other tables still empty" \
  test "$("${ADMIN[@]}" -d seedmissing -At -c "select (select count(*) from studio_settings)||'/'||(select count(*) from packages)||'/'||(select count(*) from package_start_times)")" = "0/0/0"
no_leaks "seed refusals"

echo "== 9. Inspection files (supabase/inspect/) run read-only: nothing is applied"
INSPECT="supabase/inspect/staging_bookings.sql"
INSPECT_SHA="$(sha256sum "$ROOT/$INSPECT" | cut -d' ' -f1)"
"${ADMIN[@]}" -d staging -c "insert into public.bookings (reference, package_id, status, starts_at, ends_at, blocked_until, price_cents, currency,
    hold_expires_at, stripe_checkout_session_id, customer_name, customer_email)
  select 'MRK-RUNNER-1', id, 'pending_payment', now() + interval '3 days', now() + interval '3 days 2 hours', now() + interval '3 days 2 hours 30 minutes',
    3989, 'eur', now() - interval '1 hour', 'cs_test_runner', 'Private Name', 'private@example.com' from public.packages order by id limit 1" >/dev/null
snapshot() { "${ADMIN[@]}" -d staging -At -c "select md5(string_agg(b::text, '|' order by id)) from public.bookings b"; }
before="$(snapshot)"
run MIGRATION_FILE="$INSPECT" MIGRATION_SHA256="$INSPECT_SHA" || fail "inspection run failed"
check "inspection: reported as read-only" grep -q "RESULT: $INSPECT inspected (read-only, nothing changed)." "$WORK/out"
check "inspection: mode logged" grep -q "Mode           : inspect (read-only session: nothing is applied)" "$WORK/out"
check "inspection: one booking listed" grep -qE "^ +1 \| [0-9a-f]{10} \| pending_payment" "$WORK/out"
check "inspection: Stripe mode shown, identifiers not" grep -qE "\| test +\|" "$WORK/out"
for private in "MRK-RUNNER-1" "cs_test_runner" "Private Name" "private@example.com"; do
  if grep -qF "$private" "$WORK/out" "$WORK/summary"; then fail "inspection leaked '$private'"; fi
done
pass "inspection: no reference, Stripe id, name or e-mail in output or summary"
check "inspection: summary says inspected" grep -q "Staging migration — inspected (read-only)" "$WORK/summary"
check "inspection: bookings byte-for-byte unchanged" test "$(snapshot)" = "$before"
no_leaks "inspection"

WRITE_TEST="supabase/inspect/zz_runner_write_test.sql"
printf 'begin;\ndelete from public.bookings;\ncommit;\n' > "$ROOT/$WRITE_TEST"
trap 'rm -f "$ROOT/$WRITE_TEST"; cleanup' EXIT
if run MIGRATION_FILE="$WRITE_TEST" MIGRATION_SHA256="$(sha256sum "$ROOT/$WRITE_TEST" | cut -d' ' -f1)"; then fail "a write in an inspection file succeeded"; fi
check "inspection write: refused by the read-only session" grep -q "read-only transaction" "$WORK/out"
check "inspection write: bookings unchanged" test "$(snapshot)" = "$before"
rm -f "$ROOT/$WRITE_TEST"
expect_refused "file not allowed" MIGRATION_FILE="supabase/inspect/../seed.sql"
expect_refused "file not allowed" MIGRATION_FILE="supabase/maintenance/cleanup.sql"
"${ADMIN[@]}" -d staging -c "delete from public.bookings where reference = 'MRK-RUNNER-1'" >/dev/null

echo
echo "MIGRATION RUNNER TESTS PASSED"
