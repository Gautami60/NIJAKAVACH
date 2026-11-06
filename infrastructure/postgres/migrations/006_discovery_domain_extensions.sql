-- ==============================================================================
-- NIJAKAVACH Migration 006: Discovery Engine Domain Extensions
-- Enhances discovery.scans, discovery.source_checks, and discovery.scan_results
-- ==============================================================================

-- 1. Discovery Scans Extensions
ALTER TABLE discovery.scans
    ADD COLUMN IF NOT EXISTS identifier_type VARCHAR(32) NOT NULL DEFAULT 'PHONE_NUMBER',
    ADD COLUMN IF NOT EXISTS failure_reason TEXT,
    ADD COLUMN IF NOT EXISTS cancellation_reason TEXT,
    ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS correlation_id VARCHAR(64);

-- Update scan status check constraint to support full scan lifecycle state machine
DO $$
BEGIN
    ALTER TABLE discovery.scans DROP CONSTRAINT IF EXISTS scans_status_check;
    ALTER TABLE discovery.scans ADD CONSTRAINT scans_status_check CHECK (
        status IN (
            'REQUESTED',
            'ELIGIBILITY_CHECK',
            'QUEUED',
            'SCHEDULED',
            'RUNNING',
            'COMPLETED',
            'PARTIALLY_COMPLETED',
            'FAILED',
            'REJECTED',
            'CANCELLED'
        )
    );
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

-- 2. Source Checks Extensions
ALTER TABLE discovery.source_checks
    ADD COLUMN IF NOT EXISTS attempt_count INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS max_retries INT NOT NULL DEFAULT 3,
    ADD COLUMN IF NOT EXISTS diagnostic_metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
    ALTER TABLE discovery.source_checks DROP CONSTRAINT IF EXISTS source_checks_status_check;
    ALTER TABLE discovery.source_checks ADD CONSTRAINT source_checks_status_check CHECK (
        status IN (
            'QUEUED',
            'IN_PROGRESS',
            'COMPLETED',
            'FAILED',
            'RATE_LIMITED',
            'CANCELLED',
            'SOURCE_UNAVAILABLE',
            'SOURCE_RESTRICTED'
        )
    );
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

-- 3. Scan Results Extensions
ALTER TABLE discovery.scan_results
    ADD COLUMN IF NOT EXISTS match_status VARCHAR(32) NOT NULL DEFAULT 'MATCH_CANDIDATE',
    ADD COLUMN IF NOT EXISTS confidence_level VARCHAR(32) NOT NULL DEFAULT 'MEDIUM',
    ADD COLUMN IF NOT EXISTS review_status VARCHAR(32) NOT NULL DEFAULT 'PENDING_REVIEW',
    ADD COLUMN IF NOT EXISTS raw_snippet TEXT,
    ADD COLUMN IF NOT EXISTS first_discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

DO $$
BEGIN
    ALTER TABLE discovery.scan_results DROP CONSTRAINT IF EXISTS scan_results_match_status_check;
    ALTER TABLE discovery.scan_results ADD CONSTRAINT scan_results_match_status_check CHECK (
        match_status IN (
            'MATCH_CANDIDATE',
            'MATCH_CONFIRMED',
            'NO_MATCH',
            'UNABLE_TO_VERIFY',
            'SOURCE_UNAVAILABLE',
            'SOURCE_RESTRICTED',
            'EXECUTION_FAILED'
        )
    );

    ALTER TABLE discovery.scan_results DROP CONSTRAINT IF EXISTS scan_results_confidence_check;
    ALTER TABLE discovery.scan_results ADD CONSTRAINT scan_results_confidence_check CHECK (
        confidence_level IN ('EXACT', 'HIGH', 'MEDIUM', 'LOW', 'SPECULATIVE')
    );

    ALTER TABLE discovery.scan_results DROP CONSTRAINT IF EXISTS scan_results_review_status_check;
    ALTER TABLE discovery.scan_results ADD CONSTRAINT scan_results_review_status_check CHECK (
        review_status IN ('PENDING_REVIEW', 'CONFIRMED', 'DISMISSED')
    );
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

-- 4. Dedicated Service Migration Ledger
CREATE TABLE IF NOT EXISTS discovery.schema_migrations (
    version VARCHAR(64) PRIMARY KEY,
    name VARCHAR(256) NOT NULL,
    checksum VARCHAR(64) NOT NULL DEFAULT '',
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Ensure permissions for discovery_svc_role
GRANT ALL ON TABLE discovery.schema_migrations TO discovery_svc_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA discovery TO discovery_svc_role;

