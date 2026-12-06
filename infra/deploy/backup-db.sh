#!/usr/bin/env bash
# =============================================================================
# WorkSphere PostgreSQL Backup Script
#
# Creates a custom-format compressed pg_dump backup with SHA-256 checksum and
# retention pruning. Credentials are supplied strictly via environment variables
# (PGPASSWORD / PGHOST / PGPORT / PGUSER / PGDATABASE) and NEVER echoed or
# passed on command-line arguments.
# =============================================================================
set -euo pipefail
umask 077

: "${PGHOST:?PGHOST must be set}"
: "${PGPORT:=5432}"
: "${PGDATABASE:?PGDATABASE must be set}"
: "${PGUSER:?PGUSER must be set}"
: "${PGPASSWORD:?PGPASSWORD must be set}"

BACKUP_DIR="${BACKUP_DIR:-/var/backups/worksphere}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"

if ! [[ "${BACKUP_RETENTION_DAYS}" =~ ^[0-9]+$ ]] || [ "${BACKUP_RETENTION_DAYS}" -lt 1 ]; then
  echo "ERROR: BACKUP_RETENTION_DAYS must be a positive integer" >&2
  exit 1
fi

mkdir -p "${BACKUP_DIR}"

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_FILE="${BACKUP_DIR}/${PGDATABASE}_${TIMESTAMP}.dump"
CHECKSUM_FILE="${BACKUP_FILE}.sha256"

export PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Starting PostgreSQL backup for database '${PGDATABASE}'..."

pg_dump \
  --format=custom \
  --compress=9 \
  --no-owner \
  --no-privileges \
  --file="${BACKUP_FILE}"

if command -v sha256sum >/dev/null 2>&1; then
  (cd "${BACKUP_DIR}" && sha256sum "$(basename "${BACKUP_FILE}")" > "${CHECKSUM_FILE}")
elif command -v shasum >/dev/null 2>&1; then
  (cd "${BACKUP_DIR}" && shasum -a 256 "$(basename "${BACKUP_FILE}")" > "${CHECKSUM_FILE}")
else
  echo "ERROR: Neither sha256sum nor shasum is available" >&2
  rm -f "${BACKUP_FILE}"
  exit 1
fi

BACKUP_SIZE_BYTES="$(wc -c < "${BACKUP_FILE}" | tr -d '[:space:]')"
if [ "${BACKUP_SIZE_BYTES}" -le 0 ]; then
  echo "ERROR: Backup file is empty" >&2
  rm -f "${BACKUP_FILE}" "${CHECKSUM_FILE}"
  exit 1
fi

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Backup created: ${BACKUP_FILE} (${BACKUP_SIZE_BYTES} bytes)"
echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] SHA-256 manifest written: ${CHECKSUM_FILE}"

# Prune expired backups and checksum files beyond retention window
PRUNED_COUNT=0
while IFS= read -r -d '' old_file; do
  rm -f "${old_file}" "${old_file}.sha256"
  PRUNED_COUNT=$((PRUNED_COUNT + 1))
done < <(find "${BACKUP_DIR}" -maxdepth 1 -type f -name "${PGDATABASE}_*.dump" -mtime "+${BACKUP_RETENTION_DAYS}" -print0)

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Retention pruning complete (removed ${PRUNED_COUNT} archive(s) older than ${BACKUP_RETENTION_DAYS} days)."
