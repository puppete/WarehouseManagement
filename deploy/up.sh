#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname -- "$0")/common.sh"
[[ "$#" == 0 ]] || wms_die '用法：./wms up'
wms_lock
if [[ -f "$WMS_RUNTIME/current.env" ]]; then
  wms_read_state
  compose up -d --wait --wait-timeout 120 db
  wms_recover_transaction
  wms_read_state
  # Existing installations never acquire new migrations through `up`.
  compose run --rm --no-deps --entrypoint node "app_$WMS_ACTIVE_SLOT" scripts/check-release.mjs --schema "$WMS_RELEASE_ID"
  wms_save_assets "$WMS_ACTIVE_IMAGE" "$WMS_RELEASE_ID"
  compose up -d --no-deps --wait --wait-timeout 120 "app_$WMS_ACTIVE_SLOT"
  wms_probe "$WMS_ACTIVE_SLOT" http://127.0.0.1:3000 "$WMS_RELEASE_ID"
  wms_install_gateway "$WMS_ACTIVE_SLOT"
  # `up` also applies intentional port/config changes; normal releases never
  # recreate the gateway. Reload is still needed when only its file changed.
  compose up -d --no-deps --wait --wait-timeout 120 gateway
  wms_reload_gateway
else
  WMS_RELEASE_ID="local-$(date -u +%Y%m%d%H%M%S)-$$"
  WMS_ACTIVE_IMAGE="cangxu-wms:$WMS_RELEASE_ID"
  WMS_ACTIVE_SLOT=blue
  printf '%s\n' '首次安装：构建应用镜像，启动数据库并执行基线迁移。'
  docker build --build-arg "RELEASE_ID=$WMS_RELEASE_ID" --tag "$WMS_ACTIVE_IMAGE" "$WMS_ROOT"
  wms_check_image "$WMS_ACTIVE_IMAGE" "$WMS_RELEASE_ID"
  wms_write_state "$WMS_RUNTIME/bootstrap.env" blue "$WMS_RELEASE_ID" "$WMS_ACTIVE_IMAGE" "$WMS_ACTIVE_IMAGE"
  WMS_COMPOSE_ENV="$WMS_RUNTIME/bootstrap.env"
  compose up -d --wait --wait-timeout 120 db
  # A missing state file does NOT imply an empty database. Never migrate a
  # reused v0.2 volume or an installation whose deployment state was lost.
  compose run --rm --no-deps --entrypoint node app_blue scripts/check-release.mjs --empty-database "$WMS_RELEASE_ID"
  compose run --rm --no-deps --entrypoint node app_blue scripts/migrate.mjs --initial-only
  compose run --rm --no-deps --entrypoint node app_blue scripts/check-release.mjs --schema "$WMS_RELEASE_ID"
  wms_save_assets "$WMS_ACTIVE_IMAGE" "$WMS_RELEASE_ID"
  compose up -d --no-deps --wait --wait-timeout 120 app_blue
  wms_probe blue http://127.0.0.1:3000 "$WMS_RELEASE_ID"
  wms_install_gateway blue
  compose up -d --no-deps --wait --wait-timeout 120 gateway
  wms_probe blue http://gateway:8080 "$WMS_RELEASE_ID" --assets
  mv -f -- "$WMS_RUNTIME/bootstrap.env" "$WMS_RUNTIME/current.env"
  WMS_COMPOSE_ENV="$WMS_RUNTIME/current.env"
fi
wms_probe "$WMS_ACTIVE_SLOT" http://gateway:8080 "$WMS_RELEASE_ID" --assets
if [[ "$WMS_DEPLOY_MODE" == https ]]; then compose up -d --no-deps --wait --wait-timeout 120 proxy; fi
printf '系统已启动：%s（%s）。\n' "$WMS_RELEASE_ID" "$WMS_ACTIVE_SLOT"
