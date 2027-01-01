#!/usr/bin/env bash
set -euo pipefail

cluster=$1
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -a services/control-api/migrations "$work/"
printf '%s\n' 'SELECT 1;' >"$work/migrations/9999_dev_restore_probe.sql"
attempt="$(printf '%040d' 1)-1-1"
digest=$(
  node --input-type=module - "$work/migrations" <<'NODE'
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isMigrationFilename } from "./packages/core/src/migration-format.mjs";
const root = process.argv[2];
const hash = input => createHash("sha256").update(input).digest("hex");
const rows = readdirSync(root).filter(isMigrationFilename).sort()
  .map(name => [name, hash(readFileSync(join(root, name)))]);
console.log(hash(JSON.stringify(rows)));
NODE
)
run_migrate() {
  WASALX_DEV_MIGRATION_ATTEMPT="$1" WASALX_DEV_MIGRATION_DIGEST="$2" \
    node services/control-api/dist/cli.js migrate --path "$work/migrations" >"$work/migrate.log" 2>&1
}
for invalid in attempt digest missing; do
  case "$invalid" in
  attempt)
    offered_attempt=bad
    offered_digest=$digest
    ;;
  digest)
    offered_attempt=$attempt
    offered_digest=$(printf '%064d' 0)
    ;;
  missing)
    offered_attempt=
    offered_digest=$digest
    ;;
  esac
  if run_migrate "$offered_attempt" "$offered_digest"; then
    echo "Invalid DEV migration binding was accepted: $invalid" >&2
    exit 1
  fi
  grep -F 'DEV migration inputs differ from the admitted Git tree' "$work/migrate.log"
  if grep -F 'DEV_MIGRATION_STARTED' "$work/migrate.log"; then exit 1; fi
done
run_migrate "$attempt" "$digest"
grep -Fx "DEV_MIGRATION_STARTED=$attempt" "$work/migrate.log"
grep -Fx '9999_dev_restore_probe.sql: applied' "$work/migrate.log"
run_migrate "$attempt" "$digest"
if grep -F 'DEV_MIGRATION_STARTED' "$work/migrate.log"; then exit 1; fi

client() { docker exec -i "$cluster" "$@"; }
check_schema() {
  test "$(
    client psql -U postgres -d wasalx_ci -XqAt -v ON_ERROR_STOP=1 <<'SQL'
SELECT relrowsecurity AND relforcerowsecurity
  AND has_table_privilege('wasalx_app','public.tenants','SELECT')
  AND pg_has_role('wasalx_runtime','wasalx_app','MEMBER')
  AND NOT (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname='wasalx_runtime')
  AND EXISTS (SELECT 1 FROM wasalx_schema_migrations WHERE name='9999_dev_restore_probe.sql')
FROM pg_class WHERE oid='public.webhook_routes'::regclass;
SQL
  )" = t
}
check_schema
client pg_dump -Fc -w -U postgres --dbname=wasalx_ci >"$work/database.dump"
client pg_restore --list <"$work/database.dump" >/dev/null
client pg_restore --clean --if-exists --create --exit-on-error -w -U postgres --dbname=postgres <"$work/database.dump"
check_schema
echo "DEV migration binding, start marker, and migrated PostgreSQL restore passed"
