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
# Production got its seed before migration 16 (launch prices), which
# updates the packages the seed inserted: replay it here in the same order.
echo "== Migration 16 after the seed (as in Production)"
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261230000000_launch_prices.sql"
[ "$("${PSQL[@]}" -At -c "select string_agg(id || '=' || price_cents, ',' order by id) from packages")" = "legend=17900,pro=12900,starter=6900" ] \
  || { echo "FAIL: launch prices not applied after the seed"; exit 1; }
echo "  ok - packages at the launch prices"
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
  echo "== Browser tests (WhatsApp request journeys, internal Stripe kept, real API + SQL)"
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

echo "== Agenda: 10 technicians save overlapping rentals at the same time"
DAY2="$("${PSQL[@]}" -At -c "select '$DAY'::date + 1")"
for i in $(seq 1 10); do
  ( "${PSQL[@]}" -At -c "select reference from admin_save_entry(null, 'rental', '$DAY2', '1$((i % 4)):00', '$DAY2', '15:00', 'Race $i', null, null, null, null, 'Tech $i')" \
      >"$WORK/a$i.out" 2>"$WORK/a$i.err" || true ) &
done
wait
OK=$(cat "$WORK"/a*.out | grep -c '^MRK-' || true)
CONFLICT=$(cat "$WORK"/a*.err | grep -c 'AGENDA_CONFLICT' || true)
ROWS=$("${PSQL[@]}" -At -c "select count(*) from bookings where admin_kind = 'rental' and status = 'confirmed' and customer_name like 'Race %'")
AUDIT=$("${PSQL[@]}" -At -c "select count(*) from admin_audit_log where actor like 'Tech %'")
echo "  successes=$OK  refused(AGENDA_CONFLICT)=$CONFLICT  rows=$ROWS  audit=$AUDIT"
if [ "$OK" != "1" ] || [ "$CONFLICT" != "9" ] || [ "$ROWS" != "1" ] || [ "$AUDIT" != "1" ]; then
  echo "FAIL: agenda concurrency"; exit 1
fi
echo "ok - exactly one entry saved, the others got a clear conflict, one audit row"

echo "== Agenda: maintenance racing with website holds on the same slot"
DAY3="$("${PSQL[@]}" -At -c "select '$DAY'::date + 2")"
for r in 1 2 3; do
  "${PSQL[@]}" -c "delete from blackout_periods where reason = 'Race maintenance'; delete from bookings where client_ip_hash like 'race-%'" >/dev/null
  ( "${PSQL[@]}" -At -c "select id from admin_save_entry(null, 'maintenance', '$DAY3', '09:00', '$DAY3', '23:00', 'Race maintenance', null, null, null, null, 'Tech M')" \
      >"$WORK/m.out" 2>"$WORK/m.err" || true ) &
  for i in $(seq 1 6); do
    ( "${PSQL[@]}" -At -c "select reference from create_booking_hold('starter', '$DAY3', '$(echo 10:00 12:30 15:00 17:30 20:00 10:00 | cut -d' ' -f$i)', 'race-$r-$i', repeat(md5('race$r$i'), 2))" \
        >/dev/null 2>&1 || true ) &
  done
  wait
  BAD=$("${PSQL[@]}" -At -c "select count(*) from bookings b join blackout_periods bp on bp.period && tstzrange(b.starts_at, b.ends_at, '[)')
                              where b.status in ('pending_payment','confirmed','needs_review')")
  MAINT=$("${PSQL[@]}" -At -c "select count(*) from blackout_periods where reason = 'Race maintenance'")
  HOLDS=$("${PSQL[@]}" -At -c "select count(*) from bookings where client_ip_hash like 'race-$r-%' and status = 'pending_payment'")
  echo "  round $r: maintenance=$MAINT holds=$HOLDS overlapping=$BAD"
  [ "$BAD" = "0" ] || { echo "FAIL: a hold and a closure overlap"; exit 1; }
  if [ "$MAINT" = "1" ] && [ "$HOLDS" != "0" ]; then echo "FAIL: hold inside maintenance"; exit 1; fi
  if [ "$MAINT" = "0" ]; then grep -q AGENDA_CONFLICT "$WORK/m.err" || { cat "$WORK/m.err"; echo "FAIL: maintenance refused without a conflict"; exit 1; }; fi
done
echo "ok - never a hold inside a closure: either the closure wins or it is refused with a conflict"

echo "== Requests: 10 staff confirm 10 overlapping WhatsApp requests at the same time"
DAY4="$("${PSQL[@]}" -At -c "select '$DAY'::date + 3")"
for i in $(seq 1 10); do
  "${PSQL[@]}" -At -c "select request_create('race-request-key-$i', 'rental', '4', '4 hours', '$DAY4', '1$((i % 4)):00', 240, 7490, 6190, 1300, 2100, null)" >/dev/null
done
for i in $(seq 1 10); do
  ( "${PSQL[@]}" -At -c "select request_confirm_booking(id, null, null, null, null, null, 'Race client $i', null, null, null, null, false, 'Staff $i')->>'status'
                           from booking_requests where client_ref = 'race-request-key-$i'" >"$WORK/q$i.out" 2>"$WORK/q$i.err" || true ) &
done
wait
OK=$(cat "$WORK"/q*.out | grep -c '^confirmed$' || true)
CONFLICT=$(cat "$WORK"/q*.err | grep -c 'AGENDA_CONFLICT' || true)
BOOKED=$("${PSQL[@]}" -At -c "select count(*) from bookings where customer_name like 'Race client %' and status = 'confirmed'")
OPEN=$("${PSQL[@]}" -At -c "select count(*) from booking_requests where client_ref like 'race-request-key-%' and status = 'prepared' and booking_id is null")
LINKED=$("${PSQL[@]}" -At -c "select count(*) from booking_requests r join bookings b on b.id = r.booking_id where r.client_ref like 'race-request-key-%' and r.status = 'confirmed'")
echo "  confirmed=$OK  refused(AGENDA_CONFLICT)=$CONFLICT  bookings=$BOOKED  still open=$OPEN  linked=$LINKED"
if [ "$OK" != "1" ] || [ "$CONFLICT" != "9" ] || [ "$BOOKED" != "1" ] || [ "$OPEN" != "9" ] || [ "$LINKED" != "1" ]; then
  echo "FAIL: request confirmation concurrency"; exit 1
fi
echo "ok - exactly one confirmation won; the others were refused and their requests stay open"

echo "== Requests: the same request confirmed by 6 staff at once"
"${PSQL[@]}" -At -c "select request_create('race-same-request-01', 'recording', 'pro', 'Recording Pro', '$DAY4'::date + 1, '12:30', 240, 12990, 10736, 2254, 2100, null)" >/dev/null
for i in $(seq 1 6); do
  ( "${PSQL[@]}" -At -c "select request_confirm_booking(id, null, null, null, null, null, 'Same client', null, null, null, null, false, 'Staff $i')->>'status'
                           from booking_requests where client_ref = 'race-same-request-01'" >"$WORK/s$i.out" 2>"$WORK/s$i.err" || true ) &
done
wait
OK=$(cat "$WORK"/s*.out | grep -c '^confirmed$' || true)
NOTOPEN=$(cat "$WORK"/s*.err | grep -c 'REQUEST_NOT_OPEN' || true)
BOOKED=$("${PSQL[@]}" -At -c "select count(*) from bookings where customer_name = 'Same client'")
echo "  confirmed=$OK  refused(REQUEST_NOT_OPEN)=$NOTOPEN  bookings=$BOOKED"
if [ "$OK" != "1" ] || [ "$NOTOPEN" != "5" ] || [ "$BOOKED" != "1" ]; then
  echo "FAIL: double confirmation"; exit 1
fi
echo "ok - one request, one booking"

echo
echo "ALL CHECKS PASSED"
