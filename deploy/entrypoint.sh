#!/bin/sh
set -eu
# Startup is read-only. Only the explicit first-install command runs migrations.
node /app/scripts/check-release.mjs --schema "$RELEASE_ID"
exec node /app/server.js
