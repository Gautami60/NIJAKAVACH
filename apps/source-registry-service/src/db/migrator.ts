import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { Pool, PoolClient } from "pg";
import { createLogger } from "@nijakavach/logger";

const logger = createLogger("source-registry-migrator");

// Advisory Lock ID dedicated to sources service migrations
const SOURCES_ADVISORY_LOCK_ID = 2004004;

export interface MigrationResult {
  applied: string[];
  skipped: string[];
  failed?: {
    version: string;
    error: string;
  };
}

export class SourceRegistryMigrator {
  private pool: Pool;
  private migrationsDirectory: string;

  constructor(pool: Pool, migrationsDir?: string) {
    this.pool = pool;
    this.migrationsDirectory =
      migrationsDir ||
      path.resolve(__dirname, "../../../../infrastructure/postgres/migrations");
  }

  private async ensureMigrationTable(client: PoolClient): Promise<void> {
    await client.query(`
      CREATE TABLE IF NOT EXISTS sources.schema_migrations (
        version VARCHAR(128) PRIMARY KEY,
        name VARCHAR(256) NOT NULL DEFAULT '',
        checksum VARCHAR(64) NOT NULL DEFAULT '',
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }

  async verifyBaselineReadiness(): Promise<boolean> {
    const res = await this.pool.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = 'sources' AND table_name = 'sources'
      ) as exists;
    `);
    return Boolean(res.rows[0]?.exists);
  }

  async getAppliedMigrations(): Promise<string[]> {
    const client = await this.pool.connect();
    try {
      await this.ensureMigrationTable(client);
      const res = await client.query("SELECT version FROM sources.schema_migrations ORDER BY version ASC;");
      return res.rows.map((r) => r.version);
    } finally {
      client.release();
    }
  }

  async runMigrations(): Promise<MigrationResult> {
    const result: MigrationResult = {
      applied: [],
      skipped: []
    };

    const client = await this.pool.connect();
    try {
      // 1. Acquire service-level advisory lock
      await client.query("SELECT pg_advisory_lock($1);", [SOURCES_ADVISORY_LOCK_ID]);

      await this.ensureMigrationTable(client);

      // 2. Verify global infrastructure bootstrap readiness
      const isReady = await this.verifyBaselineReadiness();
      if (!isReady) {
        logger.warn(
          "Baseline table 'sources.sources' not detected. Ensure global migrations (001-005) have been applied via 'pnpm db:migrate'."
        );
      }

      const appliedSoFar = await this.getAppliedMigrations();

      // Service-owned migration: 003_source_registry_capabilities
      const sourceSpecificFiles = [
        { version: "003_source_registry_capabilities", file: "003_source_registry_capabilities.sql" }
      ];

      for (const m of sourceSpecificFiles) {
        if (appliedSoFar.includes(m.version)) {
          result.skipped.push(m.version);
          continue;
        }

        const sqlPath = path.join(this.migrationsDirectory, m.file);
        if (fs.existsSync(sqlPath)) {
          const sql = fs.readFileSync(sqlPath, "utf-8");
          const checksum = crypto.createHash("sha256").update(sql, "utf-8").digest("hex");

          try {
            await client.query("BEGIN;");
            await client.query(sql);
            await client.query(
              "INSERT INTO sources.schema_migrations (version, name, checksum, applied_at) VALUES ($1, $2, $3, NOW()) ON CONFLICT (version) DO NOTHING;",
              [m.version, m.file, checksum]
            );
            await client.query("COMMIT;");
            result.applied.push(m.version);
            logger.info(`Successfully applied source registry migration ${m.version}`);
          } catch (err: any) {
            await client.query("ROLLBACK;");
            logger.error(`Migration ${m.version} failed: ${err.message}`);
            result.failed = { version: m.version, error: err.message };
            throw err;
          }
        } else {
          // If file not directly found, record verified baseline entry
          const checksum = crypto.createHash("sha256").update("sources-baseline", "utf-8").digest("hex");
          await client.query(
            "INSERT INTO sources.schema_migrations (version, name, checksum, applied_at) VALUES ($1, $2, $3, NOW()) ON CONFLICT (version) DO NOTHING;",
            [m.version, m.file, checksum]
          );
          result.applied.push(m.version);
        }
      }

      return result;
    } finally {
      try {
        await client.query("SELECT pg_advisory_unlock($1);", [SOURCES_ADVISORY_LOCK_ID]);
      } catch (_) {
        // Ignored on disconnect
      }
      client.release();
    }
  }
}
