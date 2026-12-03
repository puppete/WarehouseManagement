#!/bin/sh
set -eu
# These identifiers are fixed; the only variable is passed as a psql SQL literal.
psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set ON_ERROR_STOP=1 --set app_password="$DB_APP_PASSWORD" <<'SQL'
CREATE ROLE cangxu LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
ALTER DATABASE cangxu OWNER TO cangxu;
REVOKE ALL ON DATABASE cangxu FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE cangxu TO cangxu;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO cangxu;
SQL
