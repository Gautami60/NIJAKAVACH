-- ==============================================================================
-- NIJAKAVACH Migration 007: Execution Hardening & Durable Worker Idempotency
-- 1. Adds durable lease claiming columns to discovery.outbox_messages
-- 2. Creates discovery.worker_job_executions table for durable worker deduplication
-- ==============================================================================

-- 1. Outbox Messages Durable Claiming Extensions
ALTER TABLE discovery.outbox_messages
    ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS claimed_by VARCHAR(64),
    ADD COLUMN IF NOT EXISTS claim_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_error TEXT;

DO $$
BEGIN
    ALTER TABLE discovery.outbox_messages DROP CONSTRAINT IF EXISTS outbox_messages_status_check;
    ALTER TABLE discovery.outbox_messages ADD CONSTRAINT outbox_messages_status_check CHECK (
        status IN ('PENDING', 'PROCESSING', 'DISPATCHED', 'FAILED')
    );
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_discovery_outbox_claim 
ON discovery.outbox_messages(status, claim_expires_at, retry_count) 
WHERE status IN ('PENDING', 'PROCESSING');

-- 2. Durable Worker Job Executions Table
CREATE TABLE IF NOT EXISTS discovery.worker_job_executions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id UUID NOT NULL UNIQUE,
    source_check_id UUID NOT NULL REFERENCES discovery.source_checks(id) ON DELETE CASCADE,
    scan_id UUID NOT NULL REFERENCES discovery.scans(id) ON DELETE CASCADE,
    worker_id VARCHAR(64) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'RECEIVED' CHECK (
        status IN ('RECEIVED', 'PROCESSING', 'SUCCEEDED', 'RETRYABLE_FAILURE', 'TERMINAL_FAILURE')
    ),
    attempt INT NOT NULL DEFAULT 1,
    lease_expires_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_worker_executions_source_check ON discovery.worker_job_executions(source_check_id);
CREATE INDEX IF NOT EXISTS idx_worker_executions_lease ON discovery.worker_job_executions(status, lease_expires_at) WHERE status = 'PROCESSING';

-- 3. Grants for discovery_svc_role
GRANT ALL ON TABLE discovery.worker_job_executions TO discovery_svc_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA discovery TO discovery_svc_role;

