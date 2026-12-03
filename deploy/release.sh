#!/usr/bin/env bash
set -Eeuo pipefail
WMS_LOCAL_RELEASE=0
if [[ "${1:-}" == --local ]]; then WMS_LOCAL_RELEASE=1; shift; fi
if [[ "$#" != 2 ]]; then printf '%s\n' '用法：./wms release ghcr.io/组织/镜像@sha256:摘要 40位提交编号' >&2; exit 1; fi
WMS_NEW_IMAGE=$1
WMS_NEW_RELEASE=$2
. "$(dirname -- "$0")/common.sh"
if [[ "$WMS_LOCAL_RELEASE" == 1 ]]; then
  [[ "$WMS_NEW_RELEASE" =~ ^local-[a-z0-9-]+$ && "$WMS_NEW_IMAGE" == "cangxu-wms:$WMS_NEW_RELEASE" ]] || wms_die '本机构建镜像与版本标识无效。'
else
  wms_valid_remote_image "$WMS_NEW_IMAGE" && [[ "$WMS_NEW_RELEASE" =~ ^[a-f0-9]{40}$ ]] || wms_die '自动发布仅接受 ghcr.io 的不可变 sha256 镜像和 40 位小写提交编号。'
fi
wms_lock
wms_read_state
wms_recover_transaction
wms_read_state
WMS_OLD_SLOT=$WMS_ACTIVE_SLOT
WMS_OLD_RELEASE=$WMS_RELEASE_ID
WMS_NEW_SLOT=$WMS_OTHER_SLOT
WMS_OWN_TRANSACTION=0
WMS_CUTOVER_STARTED=0
WMS_CANDIDATE_STARTED=0

release_cleanup() {
  local status=$?
  trap - EXIT HUP INT TERM
  if [[ "$status" != 0 && "$WMS_OWN_TRANSACTION" == 1 ]]; then
    if cmp -s "$WMS_RUNTIME/current.env" "$WMS_RUNTIME/transaction/new.env"; then
      printf '%s\n' '新版本已提交；旧实例清理未完成。当前路由保持新版本，下次 up/release 会完成排空。' >&2
    elif [[ "$WMS_CUTOVER_STARTED" == 1 ]]; then
      printf '%s\n' '新版本切换未通过检查，正在恢复旧版本路由。' >&2
      if wms_recover_transaction; then
        printf '%s\n' '已恢复旧版本，数据库未做结构更改。' >&2
      else
        printf '%s\n' '自动恢复路由失败；已保留两个实例和恢复记录，未停止可能正在接收请求的实例。请检查 gateway 日志并运行 ./wms up。' >&2
      fi
    else
      if [[ "$WMS_CANDIDATE_STARTED" == 0 ]] || compose stop --timeout 65 "app_$WMS_NEW_SLOT"; then
        rm -rf -- "$WMS_RUNTIME/transaction"
      fi
      printf '%s\n' '候选版本未通过检查，原版本继续运行，数据库未修改。' >&2
    fi
  fi
  exit "$status"
}
trap release_cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# Check the existing application and its schema before touching the spare slot.
compose exec -T "app_$WMS_OLD_SLOT" node scripts/check-release.mjs --schema "$WMS_OLD_RELEASE"
wms_probe "$WMS_OLD_SLOT" http://gateway:8080 "$WMS_OLD_RELEASE" --assets
if [[ "$WMS_NEW_RELEASE" == "$WMS_OLD_RELEASE" ]]; then
  [[ "$WMS_NEW_IMAGE" == "$WMS_ACTIVE_IMAGE" ]] || wms_die '同一提交编号不能替换为不同镜像；请创建新提交后发布。'
  printf '版本 %s 已在运行，检查通过，无需切换。\n' "$WMS_NEW_RELEASE"
  exit 0
fi
if [[ "$WMS_LOCAL_RELEASE" == 0 ]]; then docker pull "$WMS_NEW_IMAGE"; fi
wms_check_image "$WMS_NEW_IMAGE" "$WMS_NEW_RELEASE"

mkdir "$WMS_RUNTIME/transaction"
cp "$WMS_RUNTIME/current.env" "$WMS_RUNTIME/transaction/old.env"
if [[ "$WMS_NEW_SLOT" == blue ]]; then WMS_BLUE_IMAGE=$WMS_NEW_IMAGE; else WMS_GREEN_IMAGE=$WMS_NEW_IMAGE; fi
wms_write_state "$WMS_RUNTIME/transaction/new.env" "$WMS_NEW_SLOT" "$WMS_NEW_RELEASE" "$WMS_BLUE_IMAGE" "$WMS_GREEN_IMAGE"
WMS_OWN_TRANSACTION=1
WMS_COMPOSE_ENV="$WMS_RUNTIME/transaction/new.env"
# This command only reads schema_migrations; it never runs migrate.mjs.
compose run --rm --no-deps --entrypoint node "app_$WMS_NEW_SLOT" scripts/check-release.mjs --schema "$WMS_NEW_RELEASE"
wms_save_assets "$WMS_NEW_IMAGE" "$WMS_NEW_RELEASE"
WMS_CANDIDATE_STARTED=1
compose up -d --no-deps --wait --wait-timeout 120 "app_$WMS_NEW_SLOT"
wms_probe "$WMS_NEW_SLOT" http://127.0.0.1:3000 "$WMS_NEW_RELEASE"
wms_render_gateway "$WMS_NEW_SLOT" "$WMS_RUNTIME/gateway/candidate.caddyfile"
compose exec -T gateway caddy validate --config /etc/caddy/candidate.caddyfile --adapter caddyfile

# Caddy's single reload is atomic. Keep both processes alive until the route,
# version, database health and exact static asset bytes pass through the gateway.
WMS_CUTOVER_STARTED=1
printf 'switching\n' > "$WMS_RUNTIME/transaction/phase"
mv -f -- "$WMS_RUNTIME/gateway/candidate.caddyfile" "$WMS_RUNTIME/gateway/Caddyfile"
wms_reload_gateway
for WMS_PROBE_ROUND in 1 2 3; do
  wms_probe "$WMS_NEW_SLOT" http://gateway:8080 "$WMS_NEW_RELEASE" --assets
  if [[ "$WMS_PROBE_ROUND" != 3 ]]; then sleep 2; fi
done
cp "$WMS_RUNTIME/transaction/new.env" "$WMS_RUNTIME/current.env.tmp-$$"
mv -f -- "$WMS_RUNTIME/current.env.tmp-$$" "$WMS_RUNTIME/current.env"
WMS_COMPOSE_ENV="$WMS_RUNTIME/current.env"
wms_drain_service "$WMS_OLD_SLOT"
rm -rf -- "$WMS_RUNTIME/transaction"
WMS_OWN_TRANSACTION=0
printf '发布完成：%s（%s）。库存与账号数据保持在原 PostgreSQL 数据卷中。\n' "$WMS_NEW_RELEASE" "$WMS_NEW_SLOT"
