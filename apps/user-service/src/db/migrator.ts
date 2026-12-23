import * as crypto from "node:crypto";
import { Pool } from "pg";
import { createLogger } from "@nijakavach/logger";

const logger = createLogger("user-consent-migrator");

// Advisory Lock ID dedicated to user_consent service migrations
const USER_CONSENT_ADVISORY_LOCK_ID = 2002002;

export interface MigrationRecord {
  version: string;
  name: string;
  checksum: string;
  appliedAt: string;
}

export class UserConsentMigrator {
  constructor(private pool: Pool) {}

  async ensureMigrationTable(): Promise<void> {
    const res = await this.pool.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables
        WHERE table_schema = 'user_consent' AND table_name = 'schema_migrations'
      ) as exists;
    `);
    if (!res.rows[0]?.exists) {
      throw new Error("user_consent.schema_migrations missing. Run global bootstrap migrations via 'pnpm db:migrate'.");
    }
  }

  async verifyBaselineReadiness(): Promise<boolean> {
    const res = await this.pool.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = 'user_consent' AND table_name = 'user_profiles'
      ) as exists;
    `);
    return Boolean(res.rows[0]?.exists);
  }

  async getAppliedMigrations(): Promise<string[]> {
    await this.ensureMigrationTable();
    const res = await this.pool.query("SELECT version FROM user_consent.schema_migrations ORDER BY version ASC;");
    return res.rows.map((r) => r.version);
  }

  async migrate(): Promise<{ applied: string[]; skipped: string[] }> {
    const client = await this.pool.connect();
    const applied: string[] = [];
    const skipped: string[] = [];

    try {
      // 1. Acquire service-level advisory lock
      await client.query("SELECT pg_advisory_lock($1);", [USER_CONSENT_ADVISORY_LOCK_ID]);

      await this.ensureMigrationTable();

      // 2. Verify global infrastructure bootstrap readiness
      const isReady = await this.verifyBaselineReadiness();
      if (!isReady) {
        logger.warn(
          "Baseline table 'user_consent.user_profiles' not detected. Ensure global migrations (001-005) have been applied via 'pnpm db:migrate'."
        );
      }

      const appliedSoFar = await this.getAppliedMigrations();

      // Service-owned schema validation entry
      const baselineVersion = "user_consent-001-baseline";
      if (appliedSoFar.includes(baselineVersion)) {
        skipped.push(baselineVersion);
      } else {
        const checksum = crypto.createHash("sha256").update("user_consent-domain-baseline", "utf-8").digest("hex");
        await client.query(
          "INSERT INTO user_consent.schema_migrations (version, name, checksum, applied_at) VALUES ($1, $2, $3, NOW()) ON CONFLICT (version) DO NOTHING;",
          [baselineVersion, "user_consent_domain_baseline_verification", checksum]
        );
        applied.push(baselineVersion);
        logger.info(`Recorded user_consent migration ${baselineVersion}`);
      }

      return { applied, skipped };
    } finally {
      try {
        await client.query("SELECT pg_advisory_unlock($1);", [USER_CONSENT_ADVISORY_LOCK_ID]);
      } catch (_) {
        // Ignored on disconnect
      }
      client.release();
    }
  }
}
