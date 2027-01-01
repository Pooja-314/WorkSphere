#!/usr/bin/env bash
# =============================================================================
# Runs on the CI runner: checks the settings, sends deploy-release.sh to the
# server and then checks that the site answers. Settings come from environment
# variables; see the release workflow.
# =============================================================================
set -euo pipefail
umask 077

fail() {
  echo "RELEASE STOPPED: $*" >&2
  exit 1
}

ACTION="${1:-}"
TARGET="${2:-}"
[[ "${ACTION}" =~ ^(deploy|rollback)$ ]] || fail "first argument must be deploy or rollback"
[[ "${TARGET}" =~ ^(staging|production)$ ]] || fail "second argument must be staging or production"
[[ "${IMAGE_PREFIX:-}" =~ ^[a-z0-9][a-z0-9./_-]*$ ]] || fail "IMAGE_PREFIX is missing or invalid"
[[ "${IMAGE_TAG:-}" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ ]] || fail "IMAGE_TAG is missing or invalid"

if [ "${RELEASE_DRY_RUN:-}" = "true" ]; then
  echo "DRY RUN: ${TARGET} was not changed (RELEASE_DRY_RUN is true)."
  exit 0
fi
for name in DEPLOY_HOST DEPLOY_USER DEPLOY_SSH_KEY DEPLOY_KNOWN_HOSTS BASE_URL; do
  [ -n "${!name:-}" ] || fail "${name} is not set for ${TARGET}. Set RELEASE_DRY_RUN=true to run without a server"
done

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
SSH_DIR="$(mktemp -d)"
trap 'rm -rf "${SSH_DIR}"' EXIT
printf '%s\n' "${DEPLOY_SSH_KEY}" > "${SSH_DIR}/key"
printf '%s\n' "${DEPLOY_KNOWN_HOSTS}" > "${SSH_DIR}/known_hosts"

code=0
# Only a server whose key was recorded beforehand is trusted
ssh -i "${SSH_DIR}/key" -o IdentitiesOnly=yes -o BatchMode=yes \
  -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${SSH_DIR}/known_hosts" \
  "${DEPLOY_USER}@${DEPLOY_HOST}" \
  bash -s -- "${ACTION}" "${TARGET}" "${IMAGE_PREFIX}" "${IMAGE_TAG}" < "${SCRIPT_DIR}/deploy-release.sh" || code=$?

# Only then is there something to roll back
if [ "${code}" -eq 0 ] || [ "${code}" -eq 20 ]; then
  echo "rollout_started=true" >> "${GITHUB_OUTPUT:-/dev/null}"
fi
[ "${code}" -eq 0 ] || fail "${ACTION} to ${TARGET} failed (exit code ${code})"

for endpoint in /health /ready /analytics/health /; do
  echo "Checking ${BASE_URL}${endpoint}..."
  curl --fail --silent --show-error --retry 5 --retry-delay "${HEALTH_RETRY_DELAY:-5}" --max-time 10 \
    "${BASE_URL}${endpoint}" >/dev/null || fail "${endpoint} does not answer correctly on ${TARGET}"
done
echo "${ACTION} to ${TARGET} finished and healthy."
