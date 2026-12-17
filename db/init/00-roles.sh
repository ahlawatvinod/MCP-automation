#!/bin/sh
# Postgres container init: create the schema-owner and application roles.
# mikxx_owner owns tables and bypasses RLS (needed by SECURITY DEFINER lookups).
# mikxx_app is what the services use: not an owner, cannot bypass RLS.
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v owner_pw="$MIKXX_DB_OWNER_PASSWORD" -v app_pw="$MIKXX_DB_APP_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE mikxx_owner LOGIN BYPASSRLS PASSWORD %L', :'owner_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mikxx_owner') \gexec
SELECT format('CREATE ROLE mikxx_app LOGIN NOBYPASSRLS PASSWORD %L', :'app_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mikxx_app') \gexec
SELECT format('CREATE DATABASE n8n OWNER mikxx_owner')
  WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'n8n') \gexec
SELECT format('GRANT ALL ON DATABASE %I TO mikxx_owner', current_database()) \gexec
ALTER SCHEMA public OWNER TO mikxx_owner;
SQL
