#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname -- "$0")/common.sh"
[[ "$#" == 0 ]] || wms_die '用法：./wms backup'
umask 077
mkdir -p "$WMS_ROOT/backups"
WMS_BACKUP_PATH="$WMS_ROOT/backups/cangxu-$(date -u +%Y%m%dT%H%M%SZ)-$$.dump"
WMS_BACKUP_TEMP="$WMS_BACKUP_PATH.partial"
trap 'rm -f "$WMS_BACKUP_TEMP"' EXIT HUP INT TERM
compose exec -T db sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" exec pg_dump --host=127.0.0.1 --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --format=custom --no-owner --no-privileges' > "$WMS_BACKUP_TEMP"
compose exec -T db pg_restore --list < "$WMS_BACKUP_TEMP" >/dev/null
mv "$WMS_BACKUP_TEMP" "$WMS_BACKUP_PATH"
echo "备份完成：$WMS_BACKUP_PATH"
echo '此备份包含库存、单据及员工账号；请把文件复制到另一台设备或备份存储。'
