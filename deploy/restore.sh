#!/usr/bin/env bash
set -Eeuo pipefail
if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then echo '用法：./wms restore backups/完整备份文件.dump' >&2; exit 1; fi
WMS_RESTORE_PATH=$(realpath -- "$1")
. "$(dirname -- "$0")/common.sh"
wms_lock
wms_read_state
wms_recover_transaction
wms_read_state
WMS_ARCHIVE_LIST=$(compose exec -T db pg_restore --list < "$WMS_RESTORE_PATH")
for WMS_REQUIRED_TABLE in schema_migrations warehouses app_users sessions auth_login_limits products locations stock documents movements; do
  if ! printf '%s\n' "$WMS_ARCHIVE_LIST" | awk -v table="$WMS_REQUIRED_TABLE" '$4=="TABLE" && $5=="public" && $6==table {found=1} END {exit !found}'; then
    echo "此文件不是完整仓序备份：缺少 public.$WMS_REQUIRED_TABLE。尚未停止应用或修改数据。" >&2
    exit 1
  fi
done
WMS_MIGRATION_SQL=$(compose exec -T db pg_restore --data-only --schema=public --table=schema_migrations --file=- < "$WMS_RESTORE_PATH")
WMS_MIGRATION_ROWS=$(printf '%s\n' "$WMS_MIGRATION_SQL" | awk '
  /^COPY public[.]schema_migrations \(name, checksum, applied_at\) FROM stdin;$/ {inside=1; next}
  inside && $0=="\\." {inside=0; next}
  inside {print $1 "\t" $2}')
if [ -z "$WMS_MIGRATION_ROWS" ]; then echo '备份中没有可验证的数据库版本记录，已停止恢复。' >&2; exit 1; fi
# Automatic image releases may be newer than this host checkout. Validate the
# backup against the active image, never against stale host migration files.
printf '%s\n' "$WMS_MIGRATION_ROWS" | compose exec -T "app_$WMS_ACTIVE_SLOT" node scripts/check-release.mjs --archive-schema "$WMS_RELEASE_ID"
echo '恢复会将当前库存、单据和员工账号替换为备份时的状态。期间系统暂停使用。'
echo '本脚本会先备份现有数据，并使所有旧登录会话失效。'
printf '确认请键入 RESTORE：'
read -r WMS_CONFIRM
if [ "$WMS_CONFIRM" != RESTORE ]; then echo '已取消。'; exit 1; fi
WMS_APP_STOPPED=0
WMS_RESTORE_STARTED=0
restart_on_exit() {
  if [ "$WMS_APP_STOPPED" = 1 ]; then
    if [ "$WMS_RESTORE_STARTED" = 0 ]; then
      compose start "app_$WMS_ACTIVE_SLOT" >/dev/null || true
    else
      compose stop app_blue app_green >/dev/null || true
      echo '恢复或恢复后检查未完成，应用已保持暂停。请保留恢复前自动备份，联系维护人员检查后再启动。' >&2
    fi
  fi
}
trap restart_on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
compose stop app_blue app_green
WMS_APP_STOPPED=1
bash "$WMS_ROOT/deploy/backup.sh"
WMS_RESTORE_STARTED=1
compose exec -T db sh -c 'PGPASSWORD="$DB_APP_PASSWORD" exec pg_restore --host=127.0.0.1 --username=cangxu --dbname=cangxu --clean --if-exists --no-owner --no-privileges --single-transaction --exit-on-error' < "$WMS_RESTORE_PATH"
compose exec -T db sh -c 'PGPASSWORD="$DB_APP_PASSWORD" exec psql --host=127.0.0.1 --username=cangxu --dbname=cangxu --set ON_ERROR_STOP=1 --command="DELETE FROM public.sessions"' >/dev/null
compose run --rm --no-deps --entrypoint node "app_$WMS_ACTIVE_SLOT" scripts/check-release.mjs --schema "$WMS_RELEASE_ID"
compose up -d --no-deps --wait --wait-timeout 120 "app_$WMS_ACTIVE_SLOT"
wms_probe "$WMS_ACTIVE_SLOT" http://gateway:8080 "$WMS_RELEASE_ID" --assets
WMS_APP_STOPPED=0
echo '恢复完成，请重新登录并核对库存。员工密码恢复为备份时的状态。'
