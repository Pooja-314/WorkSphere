#!/usr/bin/env bash
# =============================================================================
# WorkSphere PostgreSQL Restore Script
#
#   restore-db.sh <archive.dump> <new-database-name>
#
# Restores a backup-db.sh archive into a NEW database and proves that owners,
# grants and RLS policies match the source. It never touches an existing
# database, and removes the new one again if anything does not match.
#
# PGUSER must be a superuser (worksphere_bootstrap): objects belong to several
# roles. On a new server, run 01-init-roles.sh first, which creates the roles.
# Never restore into the database that script prepared: its default grants would
# give worksphere_app rights the original does not have, such as deleting audit
# logs. This script starts from template0 for that reason.
# =============================================================================
set -euo pipefail
umask 077

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }
fail() {
  echo "RESTORE FAILED: $*" >&2
  exit 1
}

: "${PGHOST:?PGHOST must be set}"
: "${PGPORT:=5432}"
: "${PGUSER:?PGUSER must be set}"
: "${PGPASSWORD:?PGPASSWORD must be set}"
export PGHOST PGPORT PGUSER PGPASSWORD

[ $# -eq 2 ] || fail "usage: restore-db.sh <archive.dump> <new-database-name>"
BACKUP_FILE="$1"
TARGET_DB="$2"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

[[ "${TARGET_DB}" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || fail "'${TARGET_DB}' is not a valid database name"
[ -f "${BACKUP_FILE}" ] || fail "backup archive not found: ${BACKUP_FILE}"
[ -f "${BACKUP_FILE}.sha256" ] || fail "missing checksum file: ${BACKUP_FILE}.sha256"
[ -f "${BACKUP_FILE}.security" ] \
  || fail "missing ${BACKUP_FILE}.security. Archives made before this file existed hold no permission rules and cannot be restored safely"

log "Verifying checksums..."
if command -v sha256sum >/dev/null 2>&1; then
  check=(sha256sum -c)
else
  check=(shasum -a 256 --check)
fi
[ "$(wc -l < "${BACKUP_FILE}.sha256")" -eq 2 ] || fail "the checksum file must cover the archive and its permission rules"
(cd "$(dirname "${BACKUP_FILE}")" && "${check[@]}" "$(basename "${BACKUP_FILE}").sha256") || fail "checksum mismatch"

sql() { psql -X -tA -v ON_ERROR_STOP=1 "$@"; }

[ "$(sql -d postgres -c "SELECT rolsuper FROM pg_roles WHERE rolname = current_user")" = "t" ] \
  || fail "'${PGUSER}' must be a superuser to restore objects that belong to other roles"
[ -z "$(sql -d postgres -c "SELECT 1 FROM pg_database WHERE datname = '${TARGET_DB}'")" ] \
  || fail "database '${TARGET_DB}' already exists. Choose a new name; this script never overwrites"

# A missing role would drop grants, and a stronger one would bypass every policy
while IFS='|' read -r _ role super inherit createrole createdb login replication bypassrls; do
  found="$(sql -d postgres -c "SELECT concat_ws('|', 'super=' || rolsuper, 'inherit=' || rolinherit,
    'createrole=' || rolcreaterole, 'createdb=' || rolcreatedb, 'login=' || rolcanlogin,
    'replication=' || rolreplication, 'bypassrls=' || rolbypassrls) FROM pg_roles WHERE rolname = '${role//\'/\'\'}'")"
  [ -n "${found}" ] || fail "role '${role}' does not exist on this server. Run 01-init-roles.sh first"
  [ "${found}" = "${super}|${inherit}|${createrole}|${createdb}|${login}|${replication}|${bypassrls}" ] \
    || fail "role '${role}' has different attributes on this server: ${found}"
done < <(grep '^role|' "${BACKUP_FILE}.security")

CREATED=0
FINISHED=0
MANIFEST="$(mktemp)"
cleanup() {
  local code=$?
  trap - EXIT
  rm -f "${MANIFEST}"
  if [ "${CREATED}" -eq 1 ] && [ "${FINISHED}" -ne 1 ]; then
    dropdb --if-exists --force --maintenance-db=postgres "${TARGET_DB}" \
      || echo "RESTORE FAILED: could not remove the incomplete database '${TARGET_DB}'" >&2
    [ "${code}" -ne 0 ] || code=1
  fi
  exit "${code}"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

log "Creating database '${TARGET_DB}'..."
createdb --maintenance-db=postgres --template=template0 "${TARGET_DB}" || fail "cannot create '${TARGET_DB}'"
CREATED=1
# pg_dump leaves out rights on the database itself. These match 01-init-roles.sh, and connecting
# stays closed to the runtime roles until everything has been checked.
sql -q -d "${TARGET_DB}" -c "REVOKE ALL ON DATABASE \"${TARGET_DB}\" FROM PUBLIC" >/dev/null

log "Restoring the archive..."
pg_restore --dbname="${TARGET_DB}" --single-transaction --exit-on-error "${BACKUP_FILE}" \
  || fail "pg_restore stopped with an error"

sql -q -d "${TARGET_DB}" >/dev/null <<SQL || fail "cannot set the rights on the database"
BEGIN;
ALTER DATABASE "${TARGET_DB}" OWNER TO worksphere_admin;
GRANT CONNECT ON DATABASE "${TARGET_DB}" TO worksphere_app, worksphere_authenticator, worksphere_platform_auditor;
COMMIT;
SQL

log "Comparing owners, grants and policies with the source..."
sql -d "${TARGET_DB}" -f "${SCRIPT_DIR}/security-manifest.sql" > "${MANIFEST}" || fail "cannot read the permission rules"
if ! differences="$(diff "${BACKUP_FILE}.security" "${MANIFEST}")"; then
  echo "${differences}" | grep '^[<>]' | sed 's/^</missing: /; s/^>/added:   /' | head -n 40 >&2
  fail "the restored permissions differ from the source"
fi
psql -X -q -d "${TARGET_DB}" -f "${SCRIPT_DIR}/assert-security.sql" || fail "the restored permissions are not safe"

FINISHED=1
log "Restore verified: '${TARGET_DB}' has the same $(wc -l < "${MANIFEST}" | tr -d '[:space:]') permission rules as the source."
