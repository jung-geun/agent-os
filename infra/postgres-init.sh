#!/bin/bash
set -euo pipefail
mem0_password="$(cat /run/secrets/mem0_postgres_password)"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=mem0_password="$mem0_password" <<'SQL'
CREATE ROLE mem0 LOGIN PASSWORD :'mem0_password';
CREATE DATABASE mem0 OWNER mem0;
REVOKE CONNECT ON DATABASE agent_os FROM PUBLIC;
REVOKE CONNECT ON DATABASE mem0 FROM PUBLIC;
GRANT CONNECT ON DATABASE mem0 TO mem0;
\connect mem0
CREATE EXTENSION IF NOT EXISTS vector;
SQL
unset mem0_password
