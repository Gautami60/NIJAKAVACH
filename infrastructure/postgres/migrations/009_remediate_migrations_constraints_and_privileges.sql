-- ==============================================================================
-- NIJAKAVACH Migration 009: Remediate Migration Tracking, Constraints & Privileges
-- Forward-only remediation migration. Preserves all previously applied migrations.
-- ==============================================================================

-- 1. Align schema_migrations tables with service migrators (add checksum column)
ALTER TABLE IF EXISTS identity.schema_migrations
  ADD COLUMN IF NOT EXISTS checksum VARCHAR(64) NOT NULL DEFAULT '';

ALTER TABLE IF EXISTS user_consent.schema_migrations
  ADD COLUMN IF NOT EXISTS checksum VARCHAR(64) NOT NULL DEFAULT '';

ALTER TABLE IF EXISTS audit.schema_migrations
  ADD COLUMN IF NOT EXISTS checksum VARCHAR(64) NOT NULL DEFAULT '';

-- 2. Align CHECK constraints with canonical @nijakavach/shared-types enums
-- 2a. user_consent.authorisation_records_status_check (add ACTIVE alongside existing values)
ALTER TABLE user_consent.authorisation_records
  DROP CONSTRAINT IF EXISTS authorisation_records_status_check;

ALTER TABLE user_consent.authorisation_records
  ADD CONSTRAINT authorisation_records_status_check
  CHECK (status IN ('ACTIVE', 'AUTHORISED', 'REVOKED', 'EXPIRED'));

-- 2b. sources.source_capabilities_access_method_check (add canonical SourceAccessMethod values)
ALTER TABLE sources.source_capabilities
  DROP CONSTRAINT IF EXISTS source_capabilities_access_method_check;

ALTER TABLE sources.source_capabilities
  ADD CONSTRAINT source_capabilities_access_method_check
  CHECK (access_method IN (
    'PUBLIC_HTML_GET',
    'PUBLIC_REST_API',
    'WEBFORM_POST',
    'GRIEVANCE_EMAIL',
    'OFFICIAL_API',
    'OFFICIAL_PARTNER_INTEGRATION',
    'DOCUMENTED_MANUAL_WORKFLOW',
    'USER_ASSISTED_WORKFLOW',
    'GRIEVANCE_OFFICER_NOTICE'
  ));

-- 3. Tighten schema-level privileges: revoke CREATE from all runtime service roles
REVOKE CREATE ON SCHEMA identity FROM identity_svc_role;
GRANT USAGE ON SCHEMA identity TO identity_svc_role;

REVOKE CREATE ON SCHEMA user_consent FROM user_svc_role;
GRANT USAGE ON SCHEMA user_consent TO user_svc_role;

REVOKE CREATE ON SCHEMA sources FROM sources_svc_role;
GRANT USAGE ON SCHEMA sources TO sources_svc_role;

REVOKE CREATE ON SCHEMA discovery FROM discovery_svc_role;
GRANT USAGE ON SCHEMA discovery TO discovery_svc_role;

REVOKE CREATE ON SCHEMA cases FROM cases_svc_role;
GRANT USAGE ON SCHEMA cases TO cases_svc_role;

REVOKE CREATE ON SCHEMA removals FROM removals_svc_role;
GRANT USAGE ON SCHEMA removals TO removals_svc_role;

REVOKE CREATE ON SCHEMA verification FROM verification_svc_role;
GRANT USAGE ON SCHEMA verification TO verification_svc_role;

REVOKE CREATE ON SCHEMA notifications FROM notifications_svc_role;
GRANT USAGE ON SCHEMA notifications TO notifications_svc_role;

REVOKE CREATE ON SCHEMA audit FROM audit_svc_role;
GRANT USAGE ON SCHEMA audit TO audit_svc_role;

-- 4. Tighten audit schema table privileges to strict append-only (SELECT, INSERT only)
-- Remove unnecessary REFERENCES, TRIGGER, UPDATE, DELETE, TRUNCATE privileges
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA audit FROM audit_svc_role;
GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA audit TO audit_svc_role;

REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA audit FROM audit_svc_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA audit TO audit_svc_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA audit REVOKE ALL ON TABLES FROM audit_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA audit GRANT SELECT, INSERT ON TABLES TO audit_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA audit REVOKE ALL ON SEQUENCES FROM audit_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA audit GRANT USAGE, SELECT ON SEQUENCES TO audit_svc_role;

-- 5. Remove unnecessary REFERENCES and TRIGGER from runtime roles on operational schemas
REVOKE REFERENCES, TRIGGER, TRUNCATE ON ALL TABLES IN SCHEMA identity FROM identity_svc_role;
REVOKE REFERENCES, TRIGGER, TRUNCATE ON ALL TABLES IN SCHEMA user_consent FROM user_svc_role;
REVOKE REFERENCES, TRIGGER, TRUNCATE ON ALL TABLES IN SCHEMA sources FROM sources_svc_role;
REVOKE REFERENCES, TRIGGER, TRUNCATE ON ALL TABLES IN SCHEMA discovery FROM discovery_svc_role;
REVOKE REFERENCES, TRIGGER, TRUNCATE ON ALL TABLES IN SCHEMA cases FROM cases_svc_role;
REVOKE REFERENCES, TRIGGER, TRUNCATE ON ALL TABLES IN SCHEMA removals FROM removals_svc_role;
REVOKE REFERENCES, TRIGGER, TRUNCATE ON ALL TABLES IN SCHEMA verification FROM verification_svc_role;
REVOKE REFERENCES, TRIGGER, TRUNCATE ON ALL TABLES IN SCHEMA notifications FROM notifications_svc_role;
