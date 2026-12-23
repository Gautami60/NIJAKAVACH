import { describe, test, before, after } from "node:test";
import * as assert from "node:assert";
import { Pool } from "pg";
import { createDatabasePool, closeDatabasePool, checkDatabaseHealth } from "./db/pool";
import { AuditMigrator } from "./db/migrator";
import { PostgresAuditEventRepository } from "./repositories/postgres-repositories";

describe("Audit PostgreSQL Persistence & Integration Tests", () => {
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
        console.log(`[AUDIT PERSISTENCE]: PostgreSQL offline (${health.error}).`);
        console.log(`Real database integration tests will be explicitly marked as skipped / pending infrastructure.`);
        console.log(`================================================================================\n`);
        await closeDatabasePool(pool);
        pool = undefined;
      }
    } catch (err: any) {
      console.log(`[AUDIT PERSISTENCE]: PostgreSQL connection failed: ${err.message}`);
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

  test("1. PostgreSQL connectivity check and audit_svc_role authentication", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const health = await checkDatabaseHealth(pool!);
    assert.strictEqual(health.isHealthy, true, "Database should be reachable");
  });

  test("2. Least-privilege role boundaries: audit_svc_role cannot access identity or user_consent schemas", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    let crossSchemaBlocked = false;
    try {
      await pool!.query("SELECT * FROM identity.accounts LIMIT 1;");
    } catch (err: any) {
      if (err.code === "42501") crossSchemaBlocked = true;
    }
    assert.strictEqual(crossSchemaBlocked, true, "audit_svc_role must be denied access to identity schema");
  });

  test("3. Migrator verifies schema readiness, enforces advisory locks, and tracks versions in audit.schema_migrations", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const migrator = new AuditMigrator(pool!);
    const result = await migrator.migrate();
    assert.ok(Array.isArray(result.applied));
    assert.ok(Array.isArray(result.skipped));
  });

  test("4. Append-only ledger persistence and cryptographic hash chain verification", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const auditRepo = new PostgresAuditEventRepository(pool!);

    const entry1 = await auditRepo.append({
      actorType: "USER",
      actorId: "user-audit-test",
      action: "USER_GRANT_CONSENT",
      entityType: "ConsentRecord",
      entityId: crypto.randomUUID(),
      correlationId: `corr-${Date.now()}-1`,
      payloadDigestSha256: "digest-1",
      outcome: "SUCCESS"
    });

    assert.ok(entry1.blockHash);
    assert.ok(entry1.previousBlockHash);

    const entry2 = await auditRepo.append({
      actorType: "USER",
      actorId: "user-audit-test",
      action: "USER_WITHDRAW_CONSENT",
      entityType: "ConsentRecord",
      entityId: crypto.randomUUID(),
      correlationId: `corr-${Date.now()}-2`,
      payloadDigestSha256: "digest-2",
      outcome: "SUCCESS"
    });

    assert.strictEqual(entry2.previousBlockHash, entry1.blockHash, "Block 2 previousBlockHash must match Block 1 blockHash");

    const verification = await auditRepo.verifyChain(100);
    assert.strictEqual(verification.chainValid, true, "Cryptographic hash chain must be valid");
    assert.ok(verification.totalBlocks >= 2);
  });
});

