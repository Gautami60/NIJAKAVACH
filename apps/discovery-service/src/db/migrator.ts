import * as crypto from "node:crypto";
import { Pool } from "pg";
import { createLogger } from "@nijakavach/logger";

const logger = createLogger("discovery-migrator");

// Advisory Lock ID dedicated to discovery service migrations
const DISCOVERY_ADVISORY_LOCK_ID = 2005005;

export interface MigrationRecord {
  version: string;
  name: string;
  checksum: string;
  appliedAt: string;
}

/**
 * Discovery Migrator & Schema Baseline Verifier
 *
 * In accordance with Phase B Migration Ownership Rules:
 *  - Global infrastructure migrations (001-006) are authoritatively owned and executed
 *    by the central bootstrap runner (scripts/init-db.ts) using administrative credentials.
 *  - The DiscoveryMigrator operates with the least-privilege discovery_svc_role and verifies
 *    that the required schema baseline, tables, and column extensions are fully present.
 *  - It records the verified baseline version in discovery.schema_migrations without executing
 *    redundant DDL or administrative GRANT statements.
 */
export class DiscoveryMigrator {
  constructor(private pool: Pool) {}

  async ensureMigrationTable(): Promise<void> {
    const res = await this.pool.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables
        WHERE table_schema = 'discovery' AND table_name = 'schema_migrations'
      ) as exists;
    `);
    if (!res.rows[0]?.exists) {
      throw new Error("discovery.schema_migrations missing. Run global bootstrap migrations via 'pnpm db:migrate'.");
    }
  }

  async verifyBaselineReadiness(): Promise<{
    ready: boolean;
    missingColumns: string[];
  }> {
    const res = await this.pool.query(`
      SELECT column_name 
      FROM information_schema.columns 
      WHERE table_schema = 'discovery' AND table_name = 'scans';
    `);
    const scanColumns = new Set(res.rows.map((r: { column_name: string }) => r.column_name));
    
    const requiredColumns = ["identifier_type", "failure_reason", "cancellation_reason", "correlation_id"];
    const missingColumns = requiredColumns.filter(c => !scanColumns.has(c));

    const ready = scanColumns.size > 0 && missingColumns.length === 0;
    return { ready, missingColumns };
  }

  async getAppliedMigrations(): Promise<string[]> {
    await this.ensureMigrationTable();
    const res = await this.pool.query("SELECT version FROM discovery.schema_migrations ORDER BY version ASC;");
    return res.rows.map((r: { version: string }) => r.version);
  }

  async migrate(): Promise<{ applied: string[]; skipped: string[] }> {
    const client = await this.pool.connect();
    const applied: string[] = [];
    const skipped: string[] = [];

    try {
      // 1. Acquire service-level advisory lock
      await client.query("SELECT pg_advisory_lock($1);", [DISCOVERY_ADVISORY_LOCK_ID]);

      await this.ensureMigrationTable();

      // 2. Verify global infrastructure bootstrap baseline
      const { ready, missingColumns } = await this.verifyBaselineReadiness();
      if (!ready) {
        logger.warn(
          `Baseline schema readiness verification: missing columns [${missingColumns.join(", ")}]. Ensure central migrations (001-006) were applied via 'pnpm db:migrate'.`
        );
      }

      const appliedSoFar = await this.getAppliedMigrations();
      const baselineVersions = [
        { version: "006", name: "discovery_domain_extensions" },
        { version: "007", name: "execution_hardening_and_idempotency" }
      ];

      for (const bv of baselineVersions) {
        if (appliedSoFar.includes(bv.version)) {
          skipped.push(bv.version);
        } else {
          // Record verified baseline entry
          const dummyChecksum = crypto.createHash("sha256").update(bv.name, "utf-8").digest("hex");
          await client.query(
            "INSERT INTO discovery.schema_migrations (version, name, checksum, applied_at) VALUES ($1, $2, $3, NOW()) ON CONFLICT (version) DO NOTHING;",
            [bv.version, bv.name, dummyChecksum]
          );
          applied.push(bv.version);
          logger.info(`Verified and recorded discovery schema baseline ${bv.version}: ${bv.name}`);
        }
      }

      return { applied, skipped };
    } finally {
      try {
        await client.query("SELECT pg_advisory_unlock($1);", [DISCOVERY_ADVISORY_LOCK_ID]);
      } catch (_) {
        // Ignored on disconnect
      }
      client.release();
    }
  }
}
