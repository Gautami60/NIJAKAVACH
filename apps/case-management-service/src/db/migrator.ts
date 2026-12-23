import * as crypto from "node:crypto";
import { Pool } from "pg";
import { createLogger } from "@nijakavach/logger";

const logger = createLogger("cases-migrator");

export interface MigrationStep {
  version: string;
  description: string;
  up: string;
}

export const CASES_DOMAIN_MIGRATIONS: MigrationStep[] = [
  {
    version: "008_cases_schema_and_observations",
    description: "Initialize case review lifecycle, observations table and unique constraint",
    up: `
      CREATE TABLE IF NOT EXISTS cases.schema_migrations (
          id SERIAL PRIMARY KEY,
          version VARCHAR(64) NOT NULL UNIQUE,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          checksum_sha256 VARCHAR(64) NOT NULL
      );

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

      DO $$
      BEGIN
          ALTER TABLE cases.exposure_cases DROP CONSTRAINT IF EXISTS exposure_cases_state_check;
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
    `
  }
];

export class CaseManagementMigrator {
  private static readonly ADVISORY_LOCK_ID = 2006006;

  constructor(private readonly pool: Pool) {}

  async migrate(): Promise<{ applied: string[]; skipped: string[] }> {
    const client = await this.pool.connect();
    const applied: string[] = [];
    const skipped: string[] = [];

    try {
      await client.query("SELECT pg_advisory_lock($1);", [CaseManagementMigrator.ADVISORY_LOCK_ID]);
      logger.info("Acquired advisory lock for case-management-service migrations");

      const tableCheck = await client.query(`
        SELECT EXISTS (
          SELECT FROM information_schema.tables
          WHERE table_schema = 'cases' AND table_name = 'schema_migrations'
        ) AS migrations_exists,
        EXISTS (
          SELECT FROM information_schema.tables
          WHERE table_schema = 'cases' AND table_name = 'exposure_cases'
        ) AS cases_exists,
        EXISTS (
          SELECT FROM information_schema.tables
          WHERE table_schema = 'cases' AND table_name = 'exposure_observations'
        ) AS observations_exists;
      `);

      if (!tableCheck.rows[0]?.migrations_exists || !tableCheck.rows[0]?.cases_exists || !tableCheck.rows[0]?.observations_exists) {
        throw new Error("Cases baseline tables are missing. Run global bootstrap migrations via 'pnpm db:migrate'.");
      }

      // Global bootstrap owns DDL execution for Migration 008.
      // The restricted runtime role only verifies schema readiness and records verification.
      for (const step of CASES_DOMAIN_MIGRATIONS) {
        const checkRes = await client.query(
          "SELECT version FROM cases.schema_migrations WHERE version = $1;",
          [step.version]
        );

        if (checkRes.rows.length > 0) {
          skipped.push(step.version);
          continue;
        }

        const checksum = crypto.createHash("sha256").update(step.up).digest("hex");
        await client.query(
          "INSERT INTO cases.schema_migrations (version, checksum_sha256) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING;",
          [step.version, checksum]
        );
        applied.push(step.version);
        logger.info(`Verified and recorded case management schema baseline: ${step.version}`);
      }

      return { applied, skipped };
    } finally {
      try {
        await client.query("SELECT pg_advisory_unlock($1);", [CaseManagementMigrator.ADVISORY_LOCK_ID]);
      } catch (_) {}
      client.release();
    }
  }

  async getAppliedVersions(): Promise<string[]> {
    const client = await this.pool.connect();
    try {
      const res = await client.query(
        "SELECT version FROM cases.schema_migrations ORDER BY id ASC;"
      );
      return res.rows.map((r) => r.version);
    } catch {
      return [];
    } finally {
      client.release();
    }
  }
}

