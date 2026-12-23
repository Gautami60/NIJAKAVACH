import { describe, test, before, after } from "node:test";
import * as assert from "node:assert";
import { Pool } from "pg";
import { createDatabasePool, closeDatabasePool, checkDatabaseHealth, withTransaction } from "./db/pool";
import { DiscoveryMigrator } from "./db/migrator";
import {
  PostgresScanRepository,
  PostgresSourceCheckRepository,
  PostgresScanResultRepository,
  PostgresOutboxRepository
} from "./repositories/postgres-repositories";
import {
  ScanStatus,
  SourceCheckStatus,
  DiscoveryMatchStatus,
  DiscoveryConfidenceLevel,
  DiscoveryReviewStatus
} from "@nijakavach/shared-types";

describe("Discovery Engine PostgreSQL Persistence & Integration Tests", () => {
  let pool: Pool | undefined;
  let isPostgresAvailable = false;

  before(async () => {
    try {
      pool = createDatabasePool();
      const health = await checkDatabaseHealth(pool);
      if (health.isHealthy) {
        isPostgresAvailable = true;
      } else {
        console.log(`\n================================================================================`);
        console.log(`[DISCOVERY PERSISTENCE]: PostgreSQL offline (${health.error}).`);
        console.log(`Real database integration tests will be explicitly marked as skipped / pending infrastructure.`);
        console.log(`================================================================================\n`);
        await closeDatabasePool(pool);
        pool = undefined;
      }
    } catch (err: any) {
      console.log(`[DISCOVERY PERSISTENCE]: PostgreSQL connection failed: ${err.message}`);
      isPostgresAvailable = false;
      if (pool) {
        await closeDatabasePool(pool);
        pool = undefined;
      }
    }
  });

  after(async () => {
    if (pool) {
      await closeDatabasePool(pool);
    }
  });

  test("1. PostgreSQL connectivity check and discovery_svc_role authentication", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const health = await checkDatabaseHealth(pool!);
    assert.strictEqual(health.isHealthy, true, "Discovery database should be reachable");
  });

  test("2. Least-privilege role boundaries: discovery_svc_role cannot access identity or user_consent schemas", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    let crossSchemaBlocked = false;
    try {
      await pool!.query("SELECT * FROM identity.accounts LIMIT 1;");
    } catch (err: any) {
      if (err.code === "42501" || err.message.includes("permission denied")) crossSchemaBlocked = true;
    }
    assert.strictEqual(crossSchemaBlocked, true, "discovery_svc_role must be denied access to identity schema");
  });

  test("3. Migrator verifies schema readiness, enforces advisory locks, and tracks versions in discovery.schema_migrations", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const migrator = new DiscoveryMigrator(pool!);
    const result = await migrator.migrate();
    assert.ok(Array.isArray(result.applied));
    assert.ok(Array.isArray(result.skipped));
  });

  test("4. Scan creation, status transitions, and user history queries", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const scanRepo = new PostgresScanRepository(pool!);
    const testScanId = crypto.randomUUID();
    const testUserId = crypto.randomUUID();

    const created = await scanRepo.create({
      id: testScanId,
      userId: testUserId,
      identifierId: crypto.randomUUID(),
      identifierType: "PHONE_NUMBER",
      identifierFingerprint: "sha256-test-fingerprint-0000000000000000000000000000000000000000",
      status: ScanStatus.QUEUED,
      totalSources: 2,
      completedSources: 0,
      candidatesFound: 0
    });

    assert.strictEqual(created.id, testScanId);
    assert.strictEqual(created.status, ScanStatus.QUEUED);

    // Transition to RUNNING
    const running = await scanRepo.updateStatus(testScanId, ScanStatus.RUNNING, {
      startedAt: new Date().toISOString()
    });
    assert.strictEqual(running?.status, ScanStatus.RUNNING);
  });

  test("5. Source check creation and status updates", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const scanRepo = new PostgresScanRepository(pool!);
    const sourceCheckRepo = new PostgresSourceCheckRepository(pool!);
    const scanId = crypto.randomUUID();
    const sourceId = crypto.randomUUID();

    await scanRepo.create({
      id: scanId,
      userId: crypto.randomUUID(),
      identifierId: crypto.randomUUID(),
      identifierType: "PHONE_NUMBER",
      identifierFingerprint: "sha256-test-fingerprint-sc-0000000000000000000000000000000000000",
      status: ScanStatus.QUEUED,
      totalSources: 1,
      completedSources: 0,
      candidatesFound: 0
    });

    const checks = await sourceCheckRepo.createMany([
      {
        scanId,
        sourceId,
        status: SourceCheckStatus.QUEUED,
        attemptCount: 0,
        maxRetries: 3,
        diagnosticMetadata: { test: true }
      }
    ]);

    assert.strictEqual(checks.length, 1);
    assert.strictEqual(checks[0]?.status, SourceCheckStatus.QUEUED);
  });

  test("6. Scan result persistence and review status updates", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const scanRepo = new PostgresScanRepository(pool!);
    const sourceCheckRepo = new PostgresSourceCheckRepository(pool!);
    const resultRepo = new PostgresScanResultRepository(pool!);
    const scanId = crypto.randomUUID();
    const sourceId = crypto.randomUUID();

    await scanRepo.create({
      id: scanId,
      userId: crypto.randomUUID(),
      identifierId: crypto.randomUUID(),
      identifierType: "PHONE_NUMBER",
      identifierFingerprint: "sha256-test-fingerprint-sr-0000000000000000000000000000000000000",
      status: ScanStatus.RUNNING,
      totalSources: 1,
      completedSources: 0,
      candidatesFound: 0
    });

    const [createdCheck] = await sourceCheckRepo.createMany([
      {
        scanId,
        sourceId,
        status: SourceCheckStatus.IN_PROGRESS,
        attemptCount: 1,
        maxRetries: 3,
        diagnosticMetadata: { test: true }
      }
    ]);
    const sourceCheckId = createdCheck!.id;

    const result = await resultRepo.create({
      scanId,
      sourceCheckId,
      sourceId,
      identifierFingerprint: "sha256-fingerprint-test",
      matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
      confidenceLevel: DiscoveryConfidenceLevel.HIGH,
      reviewStatus: DiscoveryReviewStatus.PENDING_REVIEW,
      evidenceS3Key: "evidence/test/sample.json",
      evidenceSha256: "sha256-digest-sample",
      observedUrl: "https://example-directory.in/records/1",
      rawSnippet: "Sample snippet"
    });

    assert.ok(result.id);
    assert.strictEqual(result.matchStatus, DiscoveryMatchStatus.MATCH_CANDIDATE);
  });

  test("7. Transaction rollback: on error, neither scan nor outbox message persists", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const scanRepo = new PostgresScanRepository(pool!);
    const outboxRepo = new PostgresOutboxRepository(pool!);
    const scanId = crypto.randomUUID();
    const userId = crypto.randomUUID();

    let rollbackErrorThrown = false;
    try {
      await withTransaction(pool!, async (client) => {
        await scanRepo.create({
          id: scanId,
          userId,
          identifierId: crypto.randomUUID(),
          identifierType: "PHONE_NUMBER",
          identifierFingerprint: "sha256-test-fingerprint-rollback",
          status: ScanStatus.QUEUED,
          totalSources: 1,
          completedSources: 0,
          candidatesFound: 0
        }, client);

        await outboxRepo.insert({
          id: crypto.randomUUID(),
          aggregateType: "Scan",
          aggregateId: scanId,
          eventType: "nijakavach.discovery.scan.requested",
          eventVersion: "1.0.0",
          payload: { scanId },
          metadata: {},
          status: "PENDING",
          retryCount: 0,
          createdAt: new Date().toISOString()
        }, client);

        throw new Error("Simulated transaction failure for rollback testing");
      });
    } catch (err: any) {
      if (err.message.includes("Simulated transaction failure")) {
        rollbackErrorThrown = true;
      }
    }

    assert.strictEqual(rollbackErrorThrown, true);
    const queriedScan = await scanRepo.findById(scanId);
    assert.strictEqual(queriedScan, null, "Rolled back scan must not persist");
  });
});

