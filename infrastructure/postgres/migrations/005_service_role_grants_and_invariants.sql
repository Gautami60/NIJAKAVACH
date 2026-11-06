-- ==============================================================================
-- NIJAKAVACH Migration 005: Service Role Grants, Default Privileges & Audit Invariants
-- Establishes explicit table-level least-privilege grants and append-only constraints.
-- ==============================================================================

-- 1. Identity Domain Grants (Schema: identity)
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA identity TO identity_svc_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA identity TO identity_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA identity GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO identity_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA identity GRANT USAGE, SELECT ON SEQUENCES TO identity_svc_role;

-- 2. User & Consent Domain Grants (Schema: user_consent)
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA user_consent TO user_svc_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA user_consent TO user_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA user_consent GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO user_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA user_consent GRANT USAGE, SELECT ON SEQUENCES TO user_svc_role;

-- 3. Sources Domain Grants (Schema: sources)
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA sources TO sources_svc_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA sources TO sources_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA sources GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO sources_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA sources GRANT USAGE, SELECT ON SEQUENCES TO sources_svc_role;

-- 4. Audit Domain Grants — Strict Append-Only Security Model (Schema: audit)
-- Only SELECT and INSERT are permitted. UPDATE, DELETE, and TRUNCATE are strictly denied.
GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA audit TO audit_svc_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA audit TO audit_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA audit GRANT SELECT, INSERT ON TABLES TO audit_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA audit GRANT USAGE, SELECT ON SEQUENCES TO audit_svc_role;

REVOKE UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA audit FROM audit_svc_role;

-- 5. Staged Downstream Domain Grants (discovery, cases, removals, verification, notifications)
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA discovery TO discovery_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA discovery GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO discovery_svc_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA cases TO cases_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA cases GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cases_svc_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA removals TO removals_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA removals GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO removals_svc_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA verification TO verification_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA verification GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO verification_svc_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA notifications TO notifications_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA notifications GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO notifications_svc_role;

-- 6. Ensure Global Migration Registry Table
CREATE TABLE IF NOT EXISTS public.schema_migrations (
    version VARCHAR(64) PRIMARY KEY,
    name VARCHAR(256) NOT NULL,
    checksum VARCHAR(64) NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    execution_time_ms INT NOT NULL DEFAULT 0
);

