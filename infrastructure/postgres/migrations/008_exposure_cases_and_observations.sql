-- ==============================================================================
-- NIJAKAVACH Migration 008: Exposure Cases, Observations & Review Pipeline
-- ==============================================================================

-- 1. Create Migration Tracking Table for Schema 'cases'
CREATE TABLE IF NOT EXISTS cases.schema_migrations (
    id SERIAL PRIMARY KEY,
    version VARCHAR(64) NOT NULL UNIQUE,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    checksum_sha256 VARCHAR(64) NOT NULL
);

-- 2. Extend cases.exposure_cases Table
-- Add optional identifier_id reference to user_consent.personal_identifiers
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'cases' AND table_name = 'exposure_cases' AND column_name = 'identifier_id'
    ) THEN
        ALTER TABLE cases.exposure_cases ADD COLUMN identifier_id UUID;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'cases' AND table_name = 'exposure_cases' AND column_name = 'source_name'
    ) THEN
        ALTER TABLE cases.exposure_cases ADD COLUMN source_name VARCHAR(255);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'cases' AND table_name = 'exposure_cases' AND column_name = 'review_reason'
    ) THEN
        ALTER TABLE cases.exposure_cases ADD COLUMN review_reason TEXT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'cases' AND table_name = 'exposure_cases' AND column_name = 'reviewed_at'
    ) THEN
        ALTER TABLE cases.exposure_cases ADD COLUMN reviewed_at TIMESTAMPTZ;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'cases' AND table_name = 'exposure_cases' AND column_name = 'reviewed_by'
    ) THEN
        ALTER TABLE cases.exposure_cases ADD COLUMN reviewed_by VARCHAR(64);
    END IF;
END $$;

-- Update state check constraint on cases.exposure_cases to include NEEDS_REVIEW, CONFIRMED, and UNCERTAIN
DO $$
BEGIN
    -- Drop existing check constraint if present
    ALTER TABLE cases.exposure_cases DROP CONSTRAINT IF EXISTS exposure_cases_state_check;
    
    -- Re-add comprehensive constraint supporting all canonical and review lifecycle states
    ALTER TABLE cases.exposure_cases ADD CONSTRAINT exposure_cases_state_check CHECK (state IN (
        'POTENTIAL_EXPOSURE_DISCOVERED',
        'NEEDS_REVIEW',
        'MATCH_CONFIRMED',
        'CONFIRMED',
        'DISMISSED_AS_FALSE_POSITIVE',
        'UNCERTAIN',
        'AWAITING_USER_AUTHORISATION',
        'REQUEST_PREPARED',
        'REQUEST_SUBMITTED',
        'REQUEST_ACKNOWLEDGED',
        'ADDITIONAL_ACTION_REQUIRED',
        'REQUEST_REJECTED',
        'SOURCE_REPORTS_REMOVAL',
        'REMOVAL_INDEPENDENTLY_VERIFIED',
        'UNABLE_TO_VERIFY',
        'INFORMATION_REAPPEARED',
        'CLOSED_RESOLVED',
        'CLOSED_NO_ACTION'
    ));
END $$;

-- 3. Idempotent Case Unique Constraint
-- Enforce that a user cannot have duplicate active cases for the exact same source and identifier fingerprint
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'uq_exposure_cases_user_source_fingerprint'
    ) THEN
        ALTER TABLE cases.exposure_cases 
        ADD CONSTRAINT uq_exposure_cases_user_source_fingerprint 
        UNIQUE (user_id, source_id, identifier_fingerprint);
    END IF;
END $$;

-- 4. Create Exposure Observations Table (Point-in-time discovery findings)
CREATE TABLE IF NOT EXISTS cases.exposure_observations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    case_id UUID NOT NULL REFERENCES cases.exposure_cases(id) ON DELETE CASCADE,
    scan_id UUID NOT NULL,
    source_check_id UUID NOT NULL UNIQUE,
    source_id UUID NOT NULL,
    observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    match_status VARCHAR(48) NOT NULL,
    confidence_level VARCHAR(32) NOT NULL DEFAULT 'EXACT',
    evidence_reference VARCHAR(512),
    evidence_digest_sha256 VARCHAR(64),
    observed_url VARCHAR(1024),
    raw_snippet TEXT,
    safe_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    correlation_id VARCHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_exposure_observations_case ON cases.exposure_observations(case_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_exposure_observations_scan ON cases.exposure_observations(scan_id);

-- 5. Extend Evidence Snapshots Table
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'cases' AND table_name = 'evidence_snapshots' AND column_name = 'observation_id'
    ) THEN
        ALTER TABLE cases.evidence_snapshots 
        ADD COLUMN observation_id UUID REFERENCES cases.exposure_observations(id) ON DELETE SET NULL;
    END IF;
END $$;

-- 6. Least-Privilege Role Permissions (cases_svc_role)
GRANT USAGE ON SCHEMA cases TO cases_svc_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA cases TO cases_svc_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA cases TO cases_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA cases GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cases_svc_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA cases GRANT USAGE, SELECT ON SEQUENCES TO cases_svc_role;

