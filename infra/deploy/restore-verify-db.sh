#!/usr/bin/env bash
# =============================================================================
# WorkSphere Automated PostgreSQL Restore-Verification Script
#
# Verifies SHA-256 integrity of a pg_dump archive, restores it into an isolated
# temporary database, asserts schema/table/row/RLS invariants, and drops the
# temporary database unconditionally on exit.
# =============================================================================
set -euo pipefail
umask 077

: "${PGHOST:?PGHOST must be set}"
: "${PGPORT:=5432}"
: "${PGUSER:?PGUSER must be set}"
: "${PGPASSWORD:?PGPASSWORD must be set}"

BACKUP_DIR="${BACKUP_DIR:-/var/backups/worksphere}"
MIN_EXPECTED_TABLES="${MIN_EXPECTED_TABLES:-23}"
MIN_EXPECTED_FORCE_RLS_TABLES="${MIN_EXPECTED_FORCE_RLS_TABLES:-22}"

if [ "${1:-}" != "" ]; then
  BACKUP_FILE="$1"
else
  BACKUP_FILE="$(find "${BACKUP_DIR}" -maxdepth 1 -type f -name '*.dump' | sort | tail -n 1)"
fi

if [ -z "${BACKUP_FILE}" ] || [ ! -f "${BACKUP_FILE}" ]; then
  echo "ERROR: Backup archive not found: ${BACKUP_FILE:-<none>}" >&2
  exit 1
fi

CHECKSUM_FILE="${BACKUP_FILE}.sha256"
if [ ! -f "${CHECKSUM_FILE}" ]; then
  echo "ERROR: Missing SHA-256 checksum file: ${CHECKSUM_FILE}" >&2
  exit 1
fi

export PGHOST PGPORT PGUSER PGPASSWORD

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Verifying SHA-256 checksum for ${BACKUP_FILE}..."
BACKUP_PARENT_DIR="$(dirname "${BACKUP_FILE}")"
if command -v sha256sum >/dev/null 2>&1; then
  (cd "${BACKUP_PARENT_DIR}" && sha256sum --check "$(basename "${CHECKSUM_FILE}")")
elif command -v shasum >/dev/null 2>&1; then
  (cd "${BACKUP_PARENT_DIR}" && shasum -a 256 --check "$(basename "${CHECKSUM_FILE}")")
else
  echo "ERROR: Neither sha256sum nor shasum is available" >&2
  exit 1
fi

TEMP_DB="worksphere_restore_verify_$(date -u +%Y%m%d%H%M%S)_$$"

cleanup() {
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Cleaning up temporary verification database '${TEMP_DB}'..."
  psql --dbname=postgres -v ON_ERROR_STOP=1 --quiet \
    -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${TEMP_DB}' AND pid <> pg_backend_pid();" \
    >/dev/null 2>&1 || true
  dropdb --if-exists "${TEMP_DB}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Creating temporary verification database '${TEMP_DB}'..."
createdb "${TEMP_DB}"

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Restoring archive into '${TEMP_DB}'..."
pg_restore \
  --dbname="${TEMP_DB}" \
  --no-owner \
  --no-privileges \
  --exit-on-error \
  "${BACKUP_FILE}"

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Running schema, row-integrity, and FORCE RLS assertions..."
TABLE_COUNT="$(psql --dbname="${TEMP_DB}" -tA -v ON_ERROR_STOP=1 -c "
  SELECT COUNT(*)
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_type = 'BASE TABLE'
    AND table_name <> '_prisma_migrations';
")"

FORCE_RLS_COUNT="$(psql --dbname="${TEMP_DB}" -tA -v ON_ERROR_STOP=1 -c "
  SELECT COUNT(*)
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relrowsecurity = true
    AND c.relforcerowsecurity = true;
")"

if [ "${TABLE_COUNT}" -lt "${MIN_EXPECTED_TABLES}" ]; then
  echo "ERROR: Expected at least ${MIN_EXPECTED_TABLES} public tables, found ${TABLE_COUNT}" >&2
  exit 1
fi

if [ "${FORCE_RLS_COUNT}" -lt "${MIN_EXPECTED_FORCE_RLS_TABLES}" ]; then
  echo "ERROR: Expected at least ${MIN_EXPECTED_FORCE_RLS_TABLES} FORCE RLS tables, found ${FORCE_RLS_COUNT}" >&2
  exit 1
fi

ROW_SUMMARY="$(psql --dbname="${TEMP_DB}" -tA -v ON_ERROR_STOP=1 -c "
  SELECT
    'users=' || (SELECT COUNT(*) FROM public.users) ||
    ' organizations=' || (SELECT COUNT(*) FROM public.organizations) ||
    ' memberships=' || (SELECT COUNT(*) FROM public.memberships) ||
    ' projects=' || (SELECT COUNT(*) FROM public.projects) ||
    ' tasks=' || (SELECT COUNT(*) FROM public.tasks) ||
    ' outbox_events=' || (SELECT COUNT(*) FROM public.outbox_events) ||
    ' audit_logs=' || (SELECT COUNT(*) FROM public.audit_logs);
")"

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Restore verification PASSED:"
echo "  - Public application tables : ${TABLE_COUNT} (min ${MIN_EXPECTED_TABLES})"
echo "  - FORCE RLS enabled tables  : ${FORCE_RLS_COUNT} (min ${MIN_EXPECTED_FORCE_RLS_TABLES})"
echo "  - Core table row summary    : ${ROW_SUMMARY}"
