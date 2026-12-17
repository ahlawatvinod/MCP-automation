-- Mikxx 0003: privileges for the application role.
GRANT USAGE ON SCHEMA public TO mikxx_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO mikxx_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO mikxx_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO mikxx_app;
-- Append-only tables: the app may insert and read, never rewrite history.
REVOKE UPDATE, DELETE ON audit_log, consent_events, approval_decisions, workflow_config_history FROM mikxx_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO mikxx_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO mikxx_app;
