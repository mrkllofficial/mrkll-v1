#!/usr/bin/env bash
# =====================================================================
# Sets up the MRKLL PRODUCTION database (a new, EMPTY Supabase project,
# separate from Staging). Called by .github/workflows/
# supabase-production-setup.yml after approval; never run by hand with
# real credentials.
#
# Actions (PRODUCTION_ACTION, validated by validate-production.js):
#   preflight  read-only session: connection, server version, Supabase
#              roles present, schema public EMPTY. Nothing is written.
#   setup      the same checks (the database MUST be empty: a database
#              that already holds tables, such as Staging, is refused
#              before anything runs), then every file of
#              supabase/deploy/production-plan.json in order, each in its
#              own transaction, stopping at the first error; then the
#              read-only status check.
#   status     read-only: supabase/status.sql and the expected state.
#
# Inputs (environment variables):
#   PRODUCTION_ACTION, PLAN_SHA256, STATUS_SHA256    from the validate job
#   PRODUCTION_PROJECT_REF, PRODUCTION_DB_HOST, PRODUCTION_DB_PORT,
#   PRODUCTION_DB_NAME, PRODUCTION_DB_USER, PRODUCTION_DB_PASSWORD
#   PRODUCTION_DB_SSLMODE (optional: require (default) | verify-ca | verify-full)
#
# Nothing sensitive is printed: no connection string is ever built; host,
# user and project ref are masked in GitHub logs; psql output is sanitised.
# =====================================================================
set -Eeuo pipefail
umask 077

started=$(date -u +%s)
WORK="$(mktemp -d)"
cleanup() {
  unset PGPASSWORD PRODUCTION_DB_PASSWORD
  rm -rf "$WORK"
}
trap cleanup EXIT

PLAN=supabase/deploy/production-plan.json
STATUS=supabase/status.sql

summary() { if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then printf '%s\n' "$@" >> "$GITHUB_STEP_SUMMARY"; fi; }
fail() {
  echo "ERROR: $*" >&2
  summary "### Production database — FAILED" "" "- $*" ""
  exit 1
}

# ---------------------------------------------------------------------
# 1. Inputs present (names only are reported, never values)
# ---------------------------------------------------------------------
missing=()
for name in PRODUCTION_ACTION PLAN_SHA256 STATUS_SHA256 \
            PRODUCTION_PROJECT_REF PRODUCTION_DB_HOST PRODUCTION_DB_PORT PRODUCTION_DB_NAME PRODUCTION_DB_USER PRODUCTION_DB_PASSWORD; do
  [ -n "${!name:-}" ] || missing+=("$name")
done
[ ${#missing[@]} -eq 0 ] || fail "missing configuration: ${missing[*]} (set them as secrets of the supabase-production environment)"
case "$PRODUCTION_ACTION" in preflight|setup|status) ;; *) fail "unknown action" ;; esac

if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
  for value in "$PRODUCTION_PROJECT_REF" "$PRODUCTION_DB_HOST" "$PRODUCTION_DB_USER"; do
    echo "::add-mask::$value"
  done
fi

sanitize() {
  local text="$1"
  text="${text//"$PRODUCTION_DB_PASSWORD"/<password>}"
  text="${text//"$PRODUCTION_DB_HOST"/<host>}"
  text="${text//"$PRODUCTION_DB_USER"/<user>}"
  text="${text//"$PRODUCTION_PROJECT_REF"/<project>}"
  printf '%s' "$text" | sed -E \
    -e 's/[0-9]{1,3}(\.[0-9]{1,3}){3}/<ip>/g' \
    -e 's/([0-9a-fA-F]{1,4}:){5,7}[0-9a-fA-F]{1,4}/<ip>/g' \
    -e 's/([0-9a-fA-F]{1,4}:)+:([0-9a-fA-F]{1,4}:?)*/<ip>/g' \
    -e 's/(password|passwd)=[^ ]*/\1=<hidden>/Ig'
}

# ---------------------------------------------------------------------
# 2. The connection data must describe ONE Supabase project consistently
# ---------------------------------------------------------------------
ref="$PRODUCTION_PROJECT_REF"
[[ "$ref" =~ ^[a-z]{20}$ ]] || fail "PRODUCTION_PROJECT_REF is not a Supabase project ref (20 lowercase letters)"
if [[ "$PRODUCTION_DB_HOST" =~ ^aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com$ ]]; then
  [ "$PRODUCTION_DB_USER" = "postgres.$ref" ] || fail "with the pooler host, PRODUCTION_DB_USER must be postgres.<PRODUCTION_PROJECT_REF>"
elif [ "$PRODUCTION_DB_HOST" = "db.$ref.supabase.co" ]; then
  [ "$PRODUCTION_DB_USER" = "postgres" ] || fail "with the direct host, PRODUCTION_DB_USER must be postgres"
else
  fail "PRODUCTION_DB_HOST is not a Supabase pooler host or db.<PRODUCTION_PROJECT_REF>.supabase.co"
fi
[[ "$PRODUCTION_DB_PORT" =~ ^(5432|6543)$ ]] || fail "PRODUCTION_DB_PORT must be 5432 (session pooler / direct) or 6543"
[[ "$PRODUCTION_DB_NAME" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || fail "PRODUCTION_DB_NAME is not a valid database name"
sslmode="${PRODUCTION_DB_SSLMODE:-require}"
case "$sslmode" in
  require|verify-ca|verify-full) ;;
  disable) [ "${MIGRATION_TEST_MODE:-}" = "1" ] && [ "${GITHUB_ACTIONS:-}" != "true" ] || fail "sslmode=disable is only allowed in local tests" ;;
  *) fail "PRODUCTION_DB_SSLMODE must be require, verify-ca or verify-full" ;;
esac

# ---------------------------------------------------------------------
# 3. Files unchanged since validation: the plan, every step, status.sql
# ---------------------------------------------------------------------
verify_file() { # path, expected sha
  [ -f "$1" ] && [ ! -L "$1" ] || fail "$1 is missing or is a symlink"
  local actual; actual="$(sha256sum "$1" | cut -d' ' -f1)"
  [ "$actual" = "$2" ] || fail "SHA-256 mismatch for $1 (expected $2, found $actual)"
}
verify_file "$PLAN" "$PLAN_SHA256"
verify_file "$STATUS" "$STATUS_SHA256"
node -e '
  const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  for (const s of p.steps) console.log(s.file + " " + s.sha256);
' "$PLAN" > "$WORK/steps"
[ -s "$WORK/steps" ] || fail "the plan has no steps"
while read -r f sha; do
  [[ "$f" =~ ^supabase/(migrations/[0-9]{14}_[a-z0-9_]+\.sql|seed\.sql|holidays\.sql)$ ]] || fail "file not allowed in Production: $f"
  [ "$f" != "supabase/migrations/20261223000000_inquiries_clients.sql" ] || fail "migration 14 (CRM) is excluded from Production"
  verify_file "$f" "$sha"
done < "$WORK/steps"
# shellcheck disable=SC1003  # the pattern matches a literal backslash (psql meta-commands)
if cut -d' ' -f1 "$WORK/steps" | xargs grep -qE '^[[:space:]]*\\' "$STATUS"; then fail "psql meta-commands are not allowed"; fi

commit="${GITHUB_SHA:-$(git rev-parse HEAD 2>/dev/null || echo unknown)}"
echo "Action         : $PRODUCTION_ACTION"
echo "Plan           : $PLAN (sha256 $PLAN_SHA256, $(wc -l < "$WORK/steps") files, verified; migration 14 excluded)"
echo "Commit         : $commit"
echo "Target         : Supabase PRODUCTION project (connection data masked)"
echo "psql           : $(psql --version)"

# ---------------------------------------------------------------------
# 4. Connection through standard libpq variables (never a URL)
# ---------------------------------------------------------------------
export PGHOST="$PRODUCTION_DB_HOST" PGPORT="$PRODUCTION_DB_PORT" PGDATABASE="$PRODUCTION_DB_NAME" \
       PGUSER="$PRODUCTION_DB_USER" PGPASSWORD="$PRODUCTION_DB_PASSWORD" PGSSLMODE="$sslmode" \
       PGAPPNAME="mrkll-production-setup" PGCONNECT_TIMEOUT="20"
unset PGSERVICE PGSERVICEFILE PGPASSFILE

run_psql() { # label, log file, psql args...
  local label="$1" log="$2"; shift 2
  local rc=0
  psql -X --no-password -v ON_ERROR_STOP=1 "$@" </dev/null >"$log.out" 2>"$log.err" || rc=$?
  if [ -s "$log.err" ]; then
    echo "--- $label: messages ---"
    sanitize "$(cat "$log.err")"; echo
  fi
  return $rc
}
why_failed() {
  case $1 in
    2) echo "connection failed (check the secrets of the supabase-production environment)" ;;
    3) echo "SQL error: this file's transaction was rolled back" ;;
    *) echo "psql exited with code $1" ;;
  esac
}

# ---------------------------------------------------------------------
# 5. Preflight (read-only): roles, emptiness
# ---------------------------------------------------------------------
if [ "$PRODUCTION_ACTION" != "status" ]; then
  echo "=== Preflight (read-only) ==="
  rc=0
  run_psql "preflight" "$WORK/pre" -A -t -F '|' \
    -c "set default_transaction_read_only = on" \
    -c "select 'server', current_setting('server_version')
        union all select 'supabase roles', (select count(*)::text from pg_roles where rolname in ('anon', 'authenticated', 'service_role'))
        union all select 'tables in public', (select count(*)::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
                                               where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f'))" || rc=$?
  [ $rc -eq 0 ] || fail "preflight: $(why_failed $rc)"
  pre="$(sanitize "$(cat "$WORK/pre.out")")"
  printf '%s\n' "$pre"
  roles="$(printf '%s\n' "$pre" | sed -n 's/^supabase roles|//p')"
  tables="$(printf '%s\n' "$pre" | sed -n 's/^tables in public|//p')"
  [ "$roles" = "3" ] || fail "preflight: the Supabase roles anon, authenticated and service_role are missing (is this a Supabase project?)"
  if [ "$tables" != "0" ]; then
    fail "preflight: the database is NOT empty ($tables tables in schema public). Production must be a NEW, empty project: nothing was applied."
  fi
  echo "Preflight OK: Supabase roles present, schema public empty."
  summary "### Production database — preflight OK" "" "Supabase roles present, schema public empty (0 tables). Server version: $(printf '%s\n' "$pre" | sed -n 's/^server|//p')." ""
  if [ "$PRODUCTION_ACTION" = "preflight" ]; then
    echo "RESULT: preflight OK — nothing was written."
    exit 0
  fi
fi

# ---------------------------------------------------------------------
# 6. Setup: every file of the plan, in order, each one transaction
# ---------------------------------------------------------------------
if [ "$PRODUCTION_ACTION" = "setup" ]; then
  n=0
  total=$(wc -l < "$WORK/steps")
  while read -r f sha; do
    n=$((n + 1))
    echo "=== [$n/$total] $f ==="
    rc=0
    run_psql "$f" "$WORK/step$n" -q \
      -c "set lock_timeout = '15s'" \
      -c "set statement_timeout = '10min'" \
      -f "$f" || rc=$?
    if [ $rc -ne 0 ]; then
      done_list="none"; [ $n -gt 1 ] && done_list="files 1-$((n - 1))"
      summary "### Production database — setup STOPPED" "" "| Field | Value |" "|---|---|" \
        "| Stopped at | $n/$total \`$f\` |" "| Reason | $(why_failed $rc) |" "| Already applied | $done_list |" "| Commit | \`$commit\` |" ""
      echo "RESULT: STOPPED at $n/$total ($f) — $(why_failed $rc). Already applied: $done_list." >&2
      exit 1
    fi
    echo "applied."
  done < "$WORK/steps"
  summary "### Production database — setup applied" "" "All $total files of the plan applied in order (migration 14 and cron.sql excluded)." ""
fi

# ---------------------------------------------------------------------
# 7. Read-only status check and the expected final state
# ---------------------------------------------------------------------
echo "=== Status check $STATUS (read-only) ==="
rc=0
run_psql "status" "$WORK/status" -A -t -F '|' \
  -c "set default_transaction_read_only = on" \
  -c "set statement_timeout = '2min'" \
  -f "$STATUS" || rc=$?
[ $rc -eq 0 ] || fail "status check: $(why_failed $rc)"
out="$(sanitize "$(grep -E '^[0-9]+\|' "$WORK/status.out" || true)")"
printf '%s\n' "$out"

problems=()
row() { printf '%s\n' "$out" | awk -F'|' -v n="$1" '$1 == n { print $3 }'; }
expect() { # row number, expected status
  local got; got="$(row "$1")"
  [ "$got" = "$2" ] || problems+=("row $1: expected $2, found ${got:-nothing}")
}
for n in 1 2 3 8 9 10 11 14 15 16 17 19 20 21; do expect "$n" APPLIED; done
for n in 4 5 6 7; do expect "$n" OK; done
if [ "$PRODUCTION_ACTION" = "setup" ]; then
  # The setup plan ends at migration 15 (its seed holds migration 13's
  # Recording prices); the launch prices come with migration 16 afterwards.
  expect 18 "MIGRATION 13 (apply 20261230000000_launch_prices.sql)"
  expect 22 "MIGRATION 15 (apply 20261230000000_launch_prices.sql)"
else
  expect 18 CATALOGUE
  expect 22 CATALOGUE
fi
expect 25 0
expect 26 "NOT APPLIED"
if [ "$PRODUCTION_ACTION" = "setup" ]; then
  for n in 13 23 24; do expect "$n" 0; done
fi

elapsed=$(( $(date -u +%s) - started ))
if [ ${#problems[@]} -gt 0 ]; then
  summary "### Production database — status check reports problems" "" "${problems[@]/#/- }" "" '```' "$out" '```' ""
  echo "RESULT: status check reports problems:" >&2
  printf '  - %s\n' "${problems[@]}" >&2
  exit 1
fi
summary "### Production database — $PRODUCTION_ACTION OK" "" \
  "Migrations 1-13 and 15 applied, migration 14 (CRM) NOT applied, $([ "$PRODUCTION_ACTION" = "setup" ] && echo "prices of the setup plan (migration 16 still to apply)" || echo "Recording and Mix & Master prices = catalogue"), security checks OK. Duration ${elapsed}s." "" \
  '```' "$out" '```' ""
echo "RESULT: $PRODUCTION_ACTION OK (${elapsed}s)."
