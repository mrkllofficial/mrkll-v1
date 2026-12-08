#!/usr/bin/env bash
# Runs the booking-system migration and tests against a throw-away local
# PostgreSQL cluster. Never touches Supabase. Requires PostgreSQL 15+ binaries.
#
#   bash scripts/db-test.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
WORK="$(mktemp -d)"
PORT="${PGPORT_TEST:-54329}"
RUN_AS=()
if [ "$(id -u)" = "0" ]; then
  chown postgres "$WORK"
  RUN_AS=(runuser -u postgres --)
fi

cleanup() {
  "${RUN_AS[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

"${RUN_AS[@]}" "$PGBIN/initdb" -D "$WORK/data" -U postgres -A trust --no-locale -E UTF8 >/dev/null
"${RUN_AS[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -o "-p $PORT -k $WORK -c listen_addresses='' -c timezone=UTC" -l "$WORK/log" -w start >/dev/null

PSQL=("$PGBIN/psql" -h "$WORK" -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 -q -X)

echo "== Supabase roles (simulated)"
"${PSQL[@]}" -f "$ROOT/supabase/tests/supabase_roles.sql"
echo "== Migrations (in order)"
for f in "$ROOT"/supabase/migrations/*.sql; do
  echo "  $(basename "$f")"
  "${PSQL[@]}" -f "$f"
done
config_snapshot() {
  "${PSQL[@]}" -At -c "select md5(string_agg(x, '|' order by x)) from (
    select 's:' || s::text as x from public.studio_settings s
    union all select 'o:' || o::text from public.opening_hours o
    union all select 'p:' || p::text from public.packages p
    union all select 't:' || t::text from public.package_start_times t) z"
}
echo "== Seed (first run only)"
"${PSQL[@]}" -f "$ROOT/supabase/seed.sql"
counts="$("${PSQL[@]}" -At -c "select (select count(*) from studio_settings)||'/'||(select count(*) from opening_hours)||'/'||(select count(*) from packages)||'/'||(select count(*) from package_start_times)")"
[ "$counts" = "1/6/3/12" ] || { echo "FAIL: seed counts $counts"; exit 1; }
echo "  ok - first run: 1 settings / 6 opening hours / 3 packages / 12 start times"
before="$(config_snapshot)"
if "${PSQL[@]}" -f "$ROOT/supabase/seed.sql" 2>"$WORK/seed2.err"; then echo "FAIL: second seed run was accepted"; exit 1; fi
grep -q "already contain data: studio_settings, opening_hours, packages, package_start_times" "$WORK/seed2.err" \
  || { cat "$WORK/seed2.err"; echo "FAIL: unexpected refusal message"; exit 1; }
[ "$(config_snapshot)" = "$before" ] || { echo "FAIL: second seed run changed data"; exit 1; }
echo "  ok - second run refused, configuration unchanged"
echo "== Holidays (twice, must be idempotent)"
for i in 1 2; do
  "${PSQL[@]}" -f "$ROOT/supabase/holidays.sql"
done

for t in "$ROOT"/supabase/tests/*.test.sql; do
  echo "== Tests: $(basename "$t")"
  if ! OUT=$("${PSQL[@]}" -At -o /dev/null -f "$t" 2>&1); then
    echo "$OUT" | sed 's/^psql:[^:]*:[0-9]*: \(NOTICE\|ERROR\):  /  /'
    echo "FAIL: database tests"; exit 1
  fi
  echo "$OUT" | sed 's/^psql:[^:]*:[0-9]*: NOTICE:  /  /'
  echo "  -> $(echo "$OUT" | grep -c ' ok - ') assertions passed"
done

# Integration tests: the real API handlers against this database.
if [ "${RUN_API_TESTS:-1}" = "1" ] && [ -d "$ROOT/tests/integration" ]; then
  echo "== API integration tests (handlers + real SQL)"
  TEST_DATABASE_URL="postgresql://postgres@/postgres?host=$WORK&port=$PORT" \
    node --test --test-concurrency=1 "$ROOT"/tests/integration/*.test.js
fi

# Browser tests of the checkout page (Chromium via Playwright), if available.
if [ "${RUN_E2E_TESTS:-1}" = "1" ] && [ -d "$ROOT/tests/e2e" ] && node -e "require('playwright')" 2>/dev/null; then
  echo "== Browser tests (checkout page, real API + SQL, fake Stripe)"
  TEST_DATABASE_URL="postgresql://postgres@/postgres?host=$WORK&port=$PORT" \
    node --test --test-concurrency=1 "$ROOT"/tests/e2e/*.test.js
elif [ "${RUN_E2E_TESTS:-1}" = "1" ]; then
  echo "== Browser tests skipped (playwright not installed)"
fi

echo "== Concurrency: 20 parallel holds on the same slot"
"${PSQL[@]}" -c "delete from blackout_periods" >/dev/null  # avoid landing on a holiday
DAY="$("${PSQL[@]}" -At -c "select d from (select (now() at time zone 'Europe/Madrid')::date + i d from generate_series(8,14) i) x where extract(isodow from d)=2 limit 1")"
for i in $(seq 1 20); do
  ( "${PSQL[@]}" -At -c "select reference from create_booking_hold('pro','$DAY','15:00','ip$i',repeat(md5('$i'),2))" >"$WORK/c$i.out" 2>"$WORK/c$i.err" || true ) &
done
wait
OK=$(cat "$WORK"/c*.out | grep -c '^MRK-' || true)
TAKEN=$(cat "$WORK"/c*.err | grep -c 'SLOT_UNAVAILABLE' || true)
ROWS=$("${PSQL[@]}" -At -c "select count(*) from bookings where status='pending_payment'")
echo "  successes=$OK  rejected(SLOT_UNAVAILABLE)=$TAKEN  active rows=$ROWS"
if [ "$OK" != "1" ] || [ "$TAKEN" != "19" ] || [ "$ROWS" != "1" ]; then
  echo "FAIL: concurrency"; exit 1
fi
echo "ok - exactly one of 20 concurrent requests obtained the slot"

echo "== Overlapping packages in parallel (pro 12:30 vs legend 12:30 vs starter 12:30)"
"${PSQL[@]}" -c "delete from bookings" >/dev/null
for p in pro legend starter pro legend starter; do
  ( "${PSQL[@]}" -At -c "select reference from create_booking_hold('$p','$DAY','12:30','x$p$RANDOM',repeat(md5('$p$RANDOM'),2))" >"$WORK/o$p$RANDOM.out" 2>/dev/null || true ) &
done
wait
ROWS=$("${PSQL[@]}" -At -c "select count(*) from bookings where status='pending_payment'")
[ "$ROWS" = "1" ] || { echo "FAIL: overlapping parallel holds ($ROWS rows)"; exit 1; }
echo "ok - only one overlapping hold survived"

echo
echo "ALL CHECKS PASSED"
