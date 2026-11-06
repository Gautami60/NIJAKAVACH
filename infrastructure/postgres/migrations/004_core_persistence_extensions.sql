-- ==============================================================================
-- NIJAKAVACH Migration 004: Core Service Persistence Schema Extensions
-- Forward-only, non-destructive column additions for full domain persistence.
-- ==============================================================================

-- 1. Identity Domain Extensions (Schema: identity)
ALTER TABLE identity.accounts
    ADD COLUMN IF NOT EXISTS full_name VARCHAR(128) DEFAULT '',
    ADD COLUMN IF NOT EXISTS roles VARCHAR(32)[] DEFAULT '{"USER"}';

-- 2. User & Consent Domain Extensions (Schema: user_consent)
ALTER TABLE user_consent.personal_identifiers
    ADD COLUMN IF NOT EXISTS verification_code VARCHAR(32);

ALTER TABLE user_consent.authorisation_records
    ADD COLUMN IF NOT EXISTS status VARCHAR(32) NOT NULL DEFAULT 'AUTHORISED'
    CHECK (status IN ('AUTHORISED', 'REVOKED', 'EXPIRED')),
    ADD COLUMN IF NOT EXISTS revocation_reason TEXT;

ALTER TABLE user_consent.data_deletion_requests
    ADD COLUMN IF NOT EXISTS reason TEXT;

-- 3. Dedicated Service Migration Ledgers
CREATE TABLE IF NOT EXISTS identity.schema_migrations (
    version VARCHAR(64) PRIMARY KEY,
    name VARCHAR(256) NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_consent.schema_migrations (
    version VARCHAR(64) PRIMARY KEY,
    name VARCHAR(256) NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit.schema_migrations (
    version VARCHAR(64) PRIMARY KEY,
    name VARCHAR(256) NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Ensure permissions for restricted service roles
GRANT ALL ON TABLE identity.schema_migrations TO identity_svc_role;
GRANT ALL ON TABLE user_consent.schema_migrations TO user_svc_role;
GRANT ALL ON TABLE audit.schema_migrations TO audit_svc_role;

