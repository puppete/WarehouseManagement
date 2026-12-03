#!/usr/bin/env bash
# GitHub Actions only: secrets are passed through step environment variables.
set +x
set -euo pipefail
umask 077

fail() {
  printf '::error::%s\n' "$1" >&2
  exit 1
}

for variable in WMS_HOST WMS_SSH_USER WMS_DEPLOY_DIR WMS_SSH_KEY WMS_KNOWN_HOSTS WMS_IMAGE RELEASE_ID GITHUB_REPOSITORY; do
  [[ -n "${!variable:-}" ]] || fail "Missing required deployment setting: $variable"
done

# Restrict every remote argument before constructing a command for the remote shell.
# Hostnames and IPv4 addresses are accepted; raw IPv6 addresses are not.
[[ ${#WMS_HOST} -le 253 ]] || fail 'WMS_HOST is too long.'
[[ "$WMS_HOST" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$ ]] || fail 'WMS_HOST must be a DNS hostname or IPv4 address without a scheme, port or shell characters.'
[[ "$WMS_SSH_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || fail 'WMS_SSH_USER must be a valid simple Linux account name.'
[[ "$WMS_DEPLOY_DIR" =~ ^/([A-Za-z0-9_-][A-Za-z0-9._-]*/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$ ]] || fail 'WMS_DEPLOY_DIR must be an absolute directory without spaces, dot segments or a trailing slash.'
[[ "$RELEASE_ID" =~ ^[0-9a-f]{40}$ ]] || fail 'RELEASE_ID must contain the full 40-character lowercase commit SHA.'
[[ "$WMS_IMAGE" =~ ^ghcr\.io/[a-z0-9]+([._-]+[a-z0-9]+)*/[a-z0-9]+([._-]+[a-z0-9]+)*@sha256:[0-9a-f]{64}$ ]] || fail 'WMS_IMAGE must be a GHCR image pinned to a sha256 digest.'
[[ "${WMS_IMAGE%@*}" == "ghcr.io/${GITHUB_REPOSITORY,,}" ]] || fail 'The deployment image does not belong to this repository.'

ssh_port="${WMS_SSH_PORT:-22}"
[[ "$ssh_port" =~ ^[1-9][0-9]{0,4}$ ]] || fail 'WMS_SSH_PORT must be an integer from 1 to 65535.'
(( ssh_port <= 65535 )) || fail 'WMS_SSH_PORT must be an integer from 1 to 65535.'

ssh_directory="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/wms-deploy.XXXXXX")"
cleanup() { rm -rf -- "$ssh_directory"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

printf '%s\n' "$WMS_SSH_KEY" > "$ssh_directory/id"
printf '%s\n' "$WMS_KNOWN_HOSTS" > "$ssh_directory/known_hosts"
chmod 600 "$ssh_directory/id" "$ssh_directory/known_hosts"
unset WMS_SSH_KEY WMS_KNOWN_HOSTS

ssh-keygen -y -P '' -f "$ssh_directory/id" > /dev/null 2>&1 || fail 'WMS_SSH_KEY must be a valid dedicated deployment key usable without an interactive passphrase.'
known_host="$WMS_HOST"
if [[ "$ssh_port" != 22 ]]; then known_host="[$WMS_HOST]:$ssh_port"; fi
ssh-keygen -F "$known_host" -f "$ssh_directory/known_hosts" > /dev/null 2>&1 || fail 'WMS_KNOWN_HOSTS has no pinned entry for this host and SSH port.'

# No runtime ssh-keyscan, interactive fallback, agent forwarding or inherited SSH config.
# All three remote arguments exclude single quotes by the validation above.
ssh -F /dev/null -T \
  -p "$ssh_port" \
  -i "$ssh_directory/id" \
  -o BatchMode=yes \
  -o IdentitiesOnly=yes \
  -o StrictHostKeyChecking=yes \
  -o "UserKnownHostsFile=$ssh_directory/known_hosts" \
  -o GlobalKnownHostsFile=/dev/null \
  -o UpdateHostKeys=no \
  -o PasswordAuthentication=no \
  -o KbdInteractiveAuthentication=no \
  -o ForwardAgent=no \
  -o ClearAllForwardings=yes \
  -o ConnectTimeout=15 \
  -o ConnectionAttempts=1 \
  -o ServerAliveInterval=15 \
  -o ServerAliveCountMax=4 \
  "$WMS_SSH_USER@$WMS_HOST" \
  "bash -s -- '$WMS_DEPLOY_DIR' '$WMS_IMAGE' '$RELEASE_ID'" <<'REMOTE'
set -euo pipefail
cd -- "$1"
exec ./wms release "$2" "$3"
REMOTE
