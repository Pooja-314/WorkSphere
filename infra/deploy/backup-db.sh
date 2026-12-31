#!/usr/bin/env bash
# =============================================================================
# WorkSphere PostgreSQL Backup Script
#
# Creates three files, or none: <name>.dump (custom-format archive, including
# owners, grants and RLS policies), <name>.dump.security (every permission rule,
# checked again on restore) and <name>.dump.sha256.
#
# The .dump name appears only after the archive was read back in full, so a file
# with that name is always a finished backup. Any problem gives a non-zero exit
# code and a line starting with "BACKUP FAILED".
#
# PGUSER must be able to read every row: a superuser (worksphere_bootstrap) or a
# role with BYPASSRLS. worksphere_admin cannot, because RLS is forced on it.
# Credentials come only from PG* environment variables and are never printed.
# =============================================================================
set -euo pipefail
umask 077

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }
fail() {
  echo "BACKUP FAILED: $*" >&2
  exit 1
}

: "${PGHOST:?PGHOST must be set}"
: "${PGPORT:=5432}"
: "${PGDATABASE:?PGDATABASE must be set}"
: "${PGUSER:?PGUSER must be set}"
: "${PGPASSWORD:?PGPASSWORD must be set}"
export PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/worksphere}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"

if ! [[ "${BACKUP_RETENTION_DAYS}" =~ ^[0-9]+$ ]] || [ "${BACKUP_RETENTION_DAYS}" -lt 1 ]; then
  fail "BACKUP_RETENTION_DAYS must be a positive integer"
fi

if command -v sha256sum >/dev/null 2>&1; then
  checksum() { sha256sum "$@"; }
elif command -v shasum >/dev/null 2>&1; then
  checksum() { shasum -a 256 "$@"; }
else
  fail "neither sha256sum nor shasum is available"
fi

BACKUP_NAME="${PGDATABASE}_$(date -u +%Y%m%dT%H%M%SZ).dump"
BACKUP_FILE="${BACKUP_DIR}/${BACKUP_NAME}"
WORK_DIR=""
CHILD_PID=""
FINISHED=0

cleanup() {
  local code=$?
  trap - EXIT
  if [ -n "${CHILD_PID}" ]; then
    kill "${CHILD_PID}" 2>/dev/null || true
    wait "${CHILD_PID}" 2>/dev/null || true
  fi
  [ -z "${WORK_DIR}" ] || rm -rf "${WORK_DIR}"
  if [ "${FINISHED}" -ne 1 ]; then
    [ "${code}" -ne 0 ] || code=1
    echo "BACKUP FAILED: no backup was created (exit code ${code})" >&2
  fi
  exit "${code}"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# In the background, because bash only handles a signal once a foreground command has ended
run() {
  "$@" &
  CHILD_PID=$!
  local code=0
  wait "${CHILD_PID}" || code=$?
  CHILD_PID=""
  return "${code}"
}

sql() { psql -X -tA -v ON_ERROR_STOP=1 "$@"; }

can_read_all="$(sql -c "SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user")" \
  || fail "cannot connect to database '${PGDATABASE}' as '${PGUSER}'"
[ "${can_read_all}" = "t" ] \
  || fail "role '${PGUSER}' cannot read rows protected by row-level security. Use worksphere_bootstrap or a role with BYPASSRLS"

mkdir -p "${BACKUP_DIR}"
# Same file system as the final name, so the last step is a rename and cannot be half done
WORK_DIR="$(mktemp -d "${BACKUP_DIR}/.incomplete-XXXXXX")"
TMP_FILE="${WORK_DIR}/${BACKUP_NAME}"

log "Starting PostgreSQL backup for database '${PGDATABASE}'..."
run pg_dump --format=custom --compress=9 --file="${TMP_FILE}" || fail "pg_dump stopped with an error"

log "Reading the archive back..."
run pg_restore --file=/dev/null "${TMP_FILE}" || fail "the archive is damaged or incomplete"
expected_tables="$(sql -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'r' AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'")" \
  || fail "cannot count the tables"
archived_tables="$(pg_restore --list "${TMP_FILE}" | grep -c ' TABLE DATA ' || true)"
[ "${expected_tables}" -gt 0 ] && [ "${archived_tables}" -eq "${expected_tables}" ] \
  || fail "the archive holds data for ${archived_tables} of ${expected_tables} tables"

sql -f "${SCRIPT_DIR}/security-manifest.sql" > "${TMP_FILE}.security" \
  || fail "cannot record the permission rules"
[ -s "${TMP_FILE}.security" ] || fail "the list of permission rules is empty"
(cd "${WORK_DIR}" && checksum "${BACKUP_NAME}" "${BACKUP_NAME}.security" > "${BACKUP_NAME}.sha256") \
  || fail "cannot write the checksum"
BACKUP_SIZE_BYTES="$(wc -c < "${TMP_FILE}" | tr -d '[:space:]')"
sync

[ ! -e "${BACKUP_FILE}" ] || fail "${BACKUP_FILE} already exists"
{ mv "${TMP_FILE}.security" "${TMP_FILE}.sha256" "${BACKUP_DIR}/" && mv "${TMP_FILE}" "${BACKUP_FILE}"; } || {
  rm -f "${BACKUP_FILE}.security" "${BACKUP_FILE}.sha256"
  fail "cannot move the finished backup into place"
}
sync
FINISHED=1

log "Backup verified: ${BACKUP_FILE} (${BACKUP_SIZE_BYTES} bytes, ${archived_tables} tables)"

# Only after a good backup, so a failing one never removes the last good copies
PRUNED_COUNT=0
while IFS= read -r -d '' old_file; do
  rm -f "${old_file}" "${old_file}.sha256" "${old_file}.security"
  PRUNED_COUNT=$((PRUNED_COUNT + 1))
done < <(find "${BACKUP_DIR}" -maxdepth 1 -type f -name "${PGDATABASE}_*.dump" -mtime "+${BACKUP_RETENTION_DAYS}" -print0)
# Left behind only when the machine or the process was killed outright
find "${BACKUP_DIR}" -maxdepth 1 -type d -name '.incomplete-*' -mtime +1 -exec rm -rf {} +

log "Retention pruning complete (removed ${PRUNED_COUNT} archive(s) older than ${BACKUP_RETENTION_DAYS} days)."
