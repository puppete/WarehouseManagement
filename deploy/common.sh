#!/usr/bin/env bash
set -Eeuo pipefail
WMS_ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
WMS_RUNTIME="$WMS_ROOT/deploy/runtime"
cd "$WMS_ROOT"

wms_die() { printf '%s\n' "$*" >&2; exit 1; }
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  wms_die '需要先安装 Docker Engine 与 Docker Compose V2。请按 README 中的官方安装链接操作。'
fi
[[ -f "$WMS_ROOT/.env" ]] || wms_die '尚未配置：请先运行 ./wms configure。'
WMS_DEPLOY_MODE=$(sed -n 's/^DEPLOY_MODE=//p' "$WMS_ROOT/.env")
case "$WMS_DEPLOY_MODE" in local|https|proxy) ;; *) wms_die '.env 中的部署模式无效，请重新运行 ./wms configure 并明确选择模式。' ;; esac
umask 077
mkdir -p "$WMS_RUNTIME/gateway" "$WMS_RUNTIME/assets" "$WMS_RUNTIME/manifests"
chmod 700 "$WMS_RUNTIME" "$WMS_RUNTIME/manifests"
chmod 755 "$WMS_RUNTIME/gateway" "$WMS_RUNTIME/assets"

compose() {
  local configuration=${WMS_COMPOSE_ENV:-"$WMS_RUNTIME/current.env"}
  local -a arguments=(--project-name cangxu-wms --project-directory "$WMS_ROOT" --env-file "$WMS_ROOT/.env")
  [[ ! -f "$configuration" ]] || arguments+=(--env-file "$configuration")
  arguments+=(-f "$WMS_ROOT/compose.yaml")
  [[ "$WMS_DEPLOY_MODE" != https ]] || arguments+=(-f "$WMS_ROOT/compose.https.yaml")
  # An inherited shell variable must not override the validated slot image file.
  env -u WMS_BLUE_IMAGE -u WMS_GREEN_IMAGE docker compose "${arguments[@]}" "$@"
}

wms_lock() {
  command -v flock >/dev/null 2>&1 || wms_die '需要 Linux util-linux 提供的 flock；请先安装它。'
  exec 9>"$WMS_RUNTIME/deploy.lock"
  flock -n 9 || { printf '%s\n' '另一个部署、恢复或停止操作正在运行；本次未修改任何服务。' >&2; exit 75; }
}

wms_valid_release() { [[ "$1" =~ ^([a-f0-9]{40}|local-[a-z0-9-]+)$ ]]; }
wms_valid_remote_image() { [[ "$1" =~ ^ghcr\.io/[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$ ]]; }
wms_valid_image() { wms_valid_remote_image "$1" || [[ "$1" =~ ^cangxu-wms:local-[a-z0-9-]+$ ]]; }

wms_state_value() {
  awk -v key="$2" 'index($0,key "=")==1 {count++; value=substr($0,length(key)+2)} END {if(count!=1)exit 1; print value}' "$1"
}

wms_read_state() {
  local path=${1:-"$WMS_RUNTIME/current.env"}
  [[ -f "$path" ]] || wms_die '尚未初始化应用，请先运行 ./wms up。'
  WMS_ACTIVE_SLOT=$(wms_state_value "$path" WMS_ACTIVE_SLOT) || wms_die '发布状态文件损坏，已停止。'
  WMS_RELEASE_ID=$(wms_state_value "$path" WMS_RELEASE_ID) || wms_die '发布状态文件损坏，已停止。'
  WMS_BLUE_IMAGE=$(wms_state_value "$path" WMS_BLUE_IMAGE) || wms_die '发布状态文件损坏，已停止。'
  WMS_GREEN_IMAGE=$(wms_state_value "$path" WMS_GREEN_IMAGE) || wms_die '发布状态文件损坏，已停止。'
  [[ "$WMS_ACTIVE_SLOT" == blue || "$WMS_ACTIVE_SLOT" == green ]] || wms_die '发布状态中的应用槽位无效。'
  wms_valid_release "$WMS_RELEASE_ID" && wms_valid_image "$WMS_BLUE_IMAGE" && wms_valid_image "$WMS_GREEN_IMAGE" || wms_die '发布状态中的版本或镜像无效。'
  if [[ "$WMS_ACTIVE_SLOT" == blue ]]; then WMS_ACTIVE_IMAGE=$WMS_BLUE_IMAGE; WMS_OTHER_SLOT=green; else WMS_ACTIVE_IMAGE=$WMS_GREEN_IMAGE; WMS_OTHER_SLOT=blue; fi
}

wms_write_state() {
  local path=$1 slot=$2 release=$3 blue=$4 green=$5
  [[ "$slot" == blue || "$slot" == green ]] && wms_valid_release "$release" && wms_valid_image "$blue" && wms_valid_image "$green" || return 1
  printf 'WMS_ACTIVE_SLOT=%s\nWMS_RELEASE_ID=%s\nWMS_BLUE_IMAGE=%s\nWMS_GREEN_IMAGE=%s\n' "$slot" "$release" "$blue" "$green" > "$path.tmp-$$"
  chmod 600 "$path.tmp-$$"
  mv -f -- "$path.tmp-$$" "$path"
}

wms_render_gateway() {
  local slot=$1 output=$2
  [[ "$slot" == blue || "$slot" == green ]] || return 1
  cat > "$output" <<CONFIG
{
  auto_https off
  admin 127.0.0.1:2019
  servers {
    timeouts {
      read_header 10s
      read_body 30s
      write 120s
      idle 60s
    }
  }
}
:8080 {
  encode zstd gzip
  request_body {
    max_size 2MB
  }
  handle_path /releases/* {
    root * /srv/releases
    header Cache-Control "public, max-age=31536000, immutable"
    header X-Content-Type-Options nosniff
    file_server
  }
  handle {
    reverse_proxy app_${slot}:3000 {
      transport http {
        dial_timeout 5s
        response_header_timeout 65s
      }
    }
  }
}
CONFIG
  chmod 644 "$output"
}

wms_install_gateway() {
  wms_render_gateway "$1" "$WMS_RUNTIME/gateway/Caddyfile.tmp-$$" || return 1
  mv -f -- "$WMS_RUNTIME/gateway/Caddyfile.tmp-$$" "$WMS_RUNTIME/gateway/Caddyfile"
}

wms_reload_gateway() {
  compose exec -T gateway caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
}

wms_probe() {
  compose exec -T "app_$1" node scripts/check-release.mjs --probe "$2" "$3" "${@:4}"
}

wms_check_image() {
  local image=$1 release=$2 revision
  revision=$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image") || return 1
  [[ "$revision" == "$release" ]] || { printf '%s\n' '镜像 revision 标签与请求的版本不符，已停止。' >&2; return 1; }
  docker run --rm --network none --entrypoint node "$image" scripts/check-release.mjs --metadata "$release"
}

wms_save_assets() {
  local image=$1 release=$2 container temporary
  if [[ -d "$WMS_RUNTIME/assets/$release" ]]; then
    [[ -f "$WMS_RUNTIME/manifests/$release.image" && "$(cat "$WMS_RUNTIME/manifests/$release.image")" == "$image" ]] || { printf '%s\n' '同一版本标识已对应另一镜像，静态资源不能被覆盖；请发布新的提交。' >&2; return 1; }
    return 0
  fi
  temporary=$(mktemp -d "$WMS_RUNTIME/assets/.extract-$release-XXXXXX") || return 1
  mkdir -p "$temporary/_next/static"
  container=$(docker create --entrypoint node "$image") || { rm -rf -- "$temporary"; return 1; }
  if ! docker cp "$container:/app/.next/static/." "$temporary/_next/static/"; then
    docker rm "$container" >/dev/null 2>&1 || true
    rm -rf -- "$temporary"
    return 1
  fi
  docker rm "$container" >/dev/null || { rm -rf -- "$temporary"; return 1; }
  chmod -R a+rX "$temporary"
  printf '%s\n' "$image" > "$WMS_RUNTIME/manifests/$release.image.tmp-$$"
  mv -f -- "$WMS_RUNTIME/manifests/$release.image.tmp-$$" "$WMS_RUNTIME/manifests/$release.image"
  mv -- "$temporary" "$WMS_RUNTIME/assets/$release"
}

wms_drain_service() {
  local slot=$1
  if [[ -n "$(compose ps --status running -q "app_$slot")" ]]; then
    printf '保留旧实例 %s 60 秒，等待已接收的请求完成。\n' "$slot"
    sleep 60
    compose stop --timeout 65 "app_$slot" || return 1
  fi
}

# The committed current.env is authoritative. A journal survives SIGKILL/power
# loss and prevents the next release from destroying a slot still receiving traffic.
wms_recover_transaction() {
  [[ -d "$WMS_RUNTIME/transaction" ]] || return 0
  printf '%s\n' '发现未完成的发布记录，先恢复已提交的路由并排空另一个实例。'
  if ! cmp -s "$WMS_RUNTIME/current.env" "$WMS_RUNTIME/transaction/old.env" && ! cmp -s "$WMS_RUNTIME/current.env" "$WMS_RUNTIME/transaction/new.env"; then
    printf '%s\n' '发布状态与恢复记录不一致，两个实例均保留；请由维护人员检查。' >&2
    return 1
  fi
  wms_read_state
  WMS_COMPOSE_ENV="$WMS_RUNTIME/current.env"
  compose up -d --no-deps --wait --wait-timeout 120 "app_$WMS_ACTIVE_SLOT" || return 1
  wms_probe "$WMS_ACTIVE_SLOT" http://127.0.0.1:3000 "$WMS_RELEASE_ID" || return 1
  wms_install_gateway "$WMS_ACTIVE_SLOT" || return 1
  if [[ -n "$(compose ps --status running -q gateway)" ]]; then
    wms_reload_gateway || return 1
  else
    compose up -d --no-deps --wait --wait-timeout 120 gateway || return 1
  fi
  wms_probe "$WMS_ACTIVE_SLOT" http://gateway:8080 "$WMS_RELEASE_ID" --assets || return 1
  wms_drain_service "$WMS_OTHER_SLOT" || return 1
  rm -rf -- "$WMS_RUNTIME/transaction"
}
