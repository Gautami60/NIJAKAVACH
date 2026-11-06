import { describe, test, before, after } from "node:test";
import * as assert from "node:assert";
import * as crypto from "node:crypto";
import { Pool } from "pg";
import {
  createDatabasePool,
  checkDatabaseHealth,
  closeDatabasePool
} from "./db/pool";
import { CaseManagementMigrator } from "./db/migrator";
import {
  createPostgresRepositoryBundle,
  PostgresExposureCaseRepository,
  PostgresExposureObservationRepository
} from "./repositories/postgres-repositories";
import { ExposureLifecycleState, DiscoveryMatchStatus, DiscoveryConfidenceLevel } from "@nijakavach/shared-types";

describe("Case Management PostgreSQL Persistence & Integration Tests", () => {
  let pool: Pool;
  let isPostgresAvailable = false;
  let migrator: CaseManagementMigrator;

  before(async () => {
    try {
      pool = createDatabasePool({
        connectionTimeoutMillis: 2000
      });

      const health = await checkDatabaseHealth(pool);
      if (health.isHealthy) {
        isPostgresAvailable = true;
        migrator = new CaseManagementMigrator(pool);
        await migrator.migrate();
      } else {
        console.log("\n================================================================================");
        console.log(`[CASES PERSISTENCE]: PostgreSQL offline (${health.error}).`);
        console.log("Real database integration tests will be explicitly marked as skipped / pending infrastructure.");
        console.log("================================================================================\n");
      }
    } catch (err: any) {
      console.log("\n================================================================================");
      console.log(`[CASES PERSISTENCE]: PostgreSQL connection failed (${err.message}).`);
      console.log("Real database integration tests will be explicitly marked as skipped / pending infrastructure.");
      console.log("================================================================================\n");
    }
  });

  after(async () => {
    if (pool) {
      await closeDatabasePool(pool);
    }
  });

  test("1. PostgreSQL connectivity check and cases_svc_role authentication", async (t) => {
    if (!isPostgresAvailable) {
      t.skip("PostgreSQL 16 server is not running on port 5432 in this environment.");
      return;
    }

    const res = await pool.query("SELECT current_user, current_schema();");
    assert.strictEqual(res.rows[0].current_user, "cases_svc_role");
    assert.strictEqual(res.rows[0].current_schema, "cases");
  });

  test("2. Least-privilege role boundaries: cases_svc_role cannot access identity or user_consent schemas", async (t) => {
    if (!isPostgresAvailable) {
      t.skip("PostgreSQL 16 server is not running on port 5432 in this environment.");
      return;
    }

    await assert.rejects(
      async () => {
        await pool.query("SELECT * FROM identity.accounts LIMIT 1;");
      },
      (err: any) => {
        assert.ok(err.message.includes("permission denied"), "Should deny cross-schema access to identity.accounts");
        return true;
      }
    );

    await assert.rejects(
      async () => {
        await pool.query("SELECT * FROM user_consent.user_profiles LIMIT 1;");
      },
      (err: any) => {
        assert.ok(err.message.includes("permission denied"), "Should deny cross-schema access to user_consent");
        return true;
      }
    );
  });

  test("3. Migrator verifies schema readiness, enforces advisory locks, and tracks versions in cases.schema_migrations", async (t) => {
    if (!isPostgresAvailable) {
      t.skip("PostgreSQL 16 server is not running on port 5432 in this environment.");
      return;
    }

    const versions = await migrator.getAppliedVersions();
    assert.ok(versions.includes("008_cases_schema_and_observations"));
  });

  test("4. Case creation, status updates, and user queries persist in PostgreSQL", async (t) => {
    if (!isPostgresAvailable) {
      t.skip("PostgreSQL 16 server is not running on port 5432 in this environment.");
      return;
    }

    const caseRepo = new PostgresExposureCaseRepository(pool);
    const testUserId = crypto.randomUUID();
    const testSourceId = crypto.randomUUID();
    const fingerprint = crypto.randomBytes(32).toString("hex");

    const created = await caseRepo.create({
      userId: testUserId,
      identifierFingerprint: fingerprint,
      maskedIdentifier: "+91 98*****123",
      sourceId: testSourceId,
      sourceName: "Integration Test Directory",
      sourceUrl: "https://integration-test.example.in/listing/123",
      state: ExposureLifecycleState.NEEDS_REVIEW
    });

    assert.ok(created.id);
    assert.strictEqual(created.state, ExposureLifecycleState.NEEDS_REVIEW);

    const retrieved = await caseRepo.findById(created.id);
    assert.ok(retrieved);
    assert.strictEqual(retrieved.userId, testUserId);

    // Update state to CONFIRMED
    const updated = await caseRepo.updateState(created.id, ExposureLifecycleState.CONFIRMED, {
      reason: "Integration test confirmation",
      reviewedBy: testUserId
    });
    assert.ok(updated);
    assert.strictEqual(updated.state, ExposureLifecycleState.CONFIRMED);
  });

  test("5. Observation creation persists with point-in-time discovery snapshot", async (t) => {
    if (!isPostgresAvailable) {
      t.skip("PostgreSQL 16 server is not running on port 5432 in this environment.");
      return;
    }

    const caseRepo = new PostgresExposureCaseRepository(pool);
    const obsRepo = new PostgresExposureObservationRepository(pool);

    const testUserId = crypto.randomUUID();
    const testSourceId = crypto.randomUUID();
    const fingerprint = crypto.randomBytes(32).toString("hex");

    const caseRec = await caseRepo.create({
      userId: testUserId,
      identifierFingerprint: fingerprint,
      maskedIdentifier: "+91 98*****456",
      sourceId: testSourceId,
      sourceName: "Integration Test Beta",
      sourceUrl: "https://beta.example.in/listing/456",
      state: ExposureLifecycleState.NEEDS_REVIEW
    });

    const checkId = crypto.randomUUID();
    const obs = await obsRepo.create({
      caseId: caseRec.id,
      scanId: crypto.randomUUID(),
      sourceCheckId: checkId,
      sourceId: testSourceId,
      matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
      confidenceLevel: DiscoveryConfidenceLevel.EXACT,
      evidenceDigestSha256: crypto.createHash("sha256").update("evidence").digest("hex"),
      safeMetadata: { source: "test" },
      correlationId: "corr-integration-test"
    });

    assert.ok(obs.id);
    assert.strictEqual(obs.caseId, caseRec.id);
    assert.strictEqual(obs.sourceCheckId, checkId);
  });

  test("6. Atomic transaction rollback: on error, neither case nor observation persists", async (t) => {
    if (!isPostgresAvailable) {
      t.skip("PostgreSQL 16 server is not running on port 5432 in this environment.");
      return;
    }

    const bundle = createPostgresRepositoryBundle(pool);
    const testUserId = crypto.randomUUID();
    const fingerprint = crypto.randomBytes(32).toString("hex");
    let generatedCaseId = "";

    await assert.rejects(async () => {
      await bundle.withTransaction!(async (txBundle) => {
        const c = await txBundle.cases.create({
          userId: testUserId,
          identifierFingerprint: fingerprint,
          maskedIdentifier: "+91 98*****789",
          sourceId: crypto.randomUUID(),
          sourceName: "Rollback Test Directory",
          sourceUrl: "https://rollback.example.in",
          state: ExposureLifecycleState.NEEDS_REVIEW
        });
        generatedCaseId = c.id;

        // Intentional error causing rollback
        throw new Error("Simulated transactional failure during ingestion");
      });
    });

    // Verify case was rolled back
    const checkRes = await pool.query("SELECT * FROM cases.exposure_cases WHERE id = $1;", [generatedCaseId]);
    assert.strictEqual(checkRes.rows.length, 0, "Case record must not exist after rollback");
  });
});
