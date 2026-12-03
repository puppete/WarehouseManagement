#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname -- "$0")/common.sh"
[[ "$#" == 0 ]] || wms_die '用法：./wms upgrade'
wms_read_state
# Building does not touch the running services. release.sh takes the deployment
# lock and re-reads the committed state after this potentially long build.
WMS_LOCAL_ID="local-$(date -u +%Y%m%d%H%M%S)-$$"
WMS_LOCAL_IMAGE="cangxu-wms:$WMS_LOCAL_ID"
printf '%s\n' '先构建本地源码，再通过同一兼容性检查和蓝绿发布流程切换。'
docker build --build-arg "RELEASE_ID=$WMS_LOCAL_ID" --tag "$WMS_LOCAL_IMAGE" "$WMS_ROOT"
exec bash "$WMS_ROOT/deploy/release.sh" --local "$WMS_LOCAL_IMAGE" "$WMS_LOCAL_ID"
