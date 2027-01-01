#!/usr/bin/env bash
# =============================================================================
# Runs on the target server, sent there by deploy-over-ssh.sh.
#
#   deploy-release.sh deploy|rollback staging|production <image-prefix> <image-tag>
#
# Everything that can fail is checked before the running application is touched.
# Exit code 20 means the rollout had already started; any other failure means the
# old version is still running.
# =============================================================================
set -euo pipefail
umask 077

fail() {
  echo "DEPLOYMENT STOPPED: $*" >&2
  exit 1
}

main() {
  [ $# -eq 4 ] || fail "expected: deploy|rollback staging|production <image-prefix> <image-tag>"
  local action="$1" target="$2" prefix="$3" tag="$4"
  [[ "${action}" =~ ^(deploy|rollback)$ ]] || fail "unknown action '${action}'"
  [[ "${target}" =~ ^(staging|production)$ ]] || fail "unknown environment '${target}'"
  [[ "${prefix}" =~ ^[a-z0-9][a-z0-9./_-]*$ ]] || fail "invalid image prefix"
  [[ "${tag}" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ ]] || fail "invalid image tag"

  cd "${WORKSPHERE_HOME:-/opt/worksphere}" || fail "the WorkSphere folder does not exist on this server"
  local env_file=".env.${target}" compose_file="infra/docker/docker-compose.yml"
  [ -f "${env_file}" ] || fail "${env_file} is missing on this server"
  [ -f "${compose_file}" ] || fail "${compose_file} is missing on this server"
  set -a
  # shellcheck disable=SC1090
  . "./${env_file}"
  set +a
  export WORKSPHERE_IMAGE_PREFIX="${prefix}" WORKSPHERE_IMAGE_TAG="${tag}"
  compose() { docker compose --env-file "${env_file}" -f "${compose_file}" "$@"; }

  echo "Pulling images for ${tag}..."
  compose pull || fail "not every image of ${tag} is available"

  if [ "${action}" = "deploy" ]; then
    prepare_database "${target}" "${prefix}/migrate:${tag}"
  fi

  echo "Starting ${tag}..."
  compose up -d --remove-orphans || exit 20
  echo "Started ${tag}."
}

prepare_database() {
  local target="$1" migrate_image="$2"
  : "${DATABASE_MIGRATION_URL:?DATABASE_MIGRATION_URL must be set}"
  : "${POSTGRES_DB:?POSTGRES_DB must be set}"
  : "${POSTGRES_BOOTSTRAP_USER:?POSTGRES_BOOTSTRAP_USER must be set}"
  : "${POSTGRES_BOOTSTRAP_PASSWORD:?POSTGRES_BOOTSTRAP_PASSWORD must be set}"

  docker pull "${migrate_image}" || fail "the migrations of this release are not available"

  # Backup and SQL come from the release, not from whatever was last copied to this server
  RELEASE_FILES="$(mktemp -d)"
  trap 'rm -rf "${RELEASE_FILES}"' EXIT
  docker run --rm "${migrate_image}" tar -cf - infra | tar -xf - -C "${RELEASE_FILES}" \
    || fail "cannot read the release files"
  local file
  for file in infra/docker/docker-compose.yml infra/deploy/Caddyfile; do
    cmp -s "${RELEASE_FILES}/${file}" "${file}" \
      || fail "${file} on this server differs from the release. Update it on the server, then run the release again"
  done

  compose up -d --wait postgres || fail "PostgreSQL is not healthy"
  local container network
  container="$(compose ps -q postgres)"
  network="$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}' "${container}")"
  [ -n "${network}" ] || fail "cannot find the database network"
  migrate() { docker run --rm --network "${network}" -e DATABASE_MIGRATION_URL "${migrate_image}" "$@"; }
  bootstrap_sql() {
    compose exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U "${POSTGRES_BOOTSTRAP_USER}" -d "${POSTGRES_DB}" -f - <"$1"
  }

  echo "Checking the migration history..."
  migrate node infra/deploy/check-migrations.mjs before || fail "this release does not fit the database"

  if [ "${target}" = "production" ]; then
    local backup_dir="${WORKSPHERE_BACKUP_DIR:-/var/backups/worksphere}"
    mkdir -p "${backup_dir}"
    # The bootstrap role: worksphere_admin cannot read rows protected by row-level security
    PGHOST=postgres PGPORT=5432 PGDATABASE="${POSTGRES_DB}" \
      PGUSER="${POSTGRES_BOOTSTRAP_USER}" PGPASSWORD="${POSTGRES_BOOTSTRAP_PASSWORD}" \
      docker compose --env-file "${env_file}" -f "${compose_file}" run --rm --no-deps -T --entrypoint bash \
      -v "${RELEASE_FILES}/infra/deploy:/release:ro" \
      -v "${backup_dir}:/var/backups/worksphere" \
      -e PGHOST -e PGPORT -e PGDATABASE -e PGUSER -e PGPASSWORD \
      -e BACKUP_DIR=/var/backups/worksphere \
      postgres /release/backup-db.sh || fail "the backup failed, so nothing was changed"
  fi

  echo "Applying migrations..."
  migrate npx --no-install prisma migrate deploy || fail "a migration failed. The old version is still running"
  # Every release, because a migration may add functions that sign-in depends on
  bootstrap_sql "${RELEASE_FILES}/infra/docker/postgres/02-apply-definer-ownership.sql" \
    || fail "function ownership could not be applied"
  migrate node infra/deploy/check-migrations.mjs after || fail "the database does not match this release"
  bootstrap_sql "${RELEASE_FILES}/infra/deploy/assert-security.sql" || fail "the database permissions are not safe"
}

# The script arrives on standard input. Reading it whole and closing that input stops a docker
# command from swallowing the lines that follow it.
main "$@" </dev/null
