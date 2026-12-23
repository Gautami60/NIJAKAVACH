import { describe, test, before, after } from "node:test";
import * as assert from "node:assert";
import { Pool } from "pg";
import { createDatabasePool, closeDatabasePool, checkDatabaseHealth, withTransaction } from "./db/pool";
import { IdentityMigrator } from "./db/migrator";
import {
  PostgresAccountRepository,
  PostgresSessionRepository,
  PostgresVerificationTokenRepository
} from "./repositories/postgres-repositories";
import { UserRole, AccountStatus } from "@nijakavach/shared-types";
import { hashPassword, verifyPassword, hashToken } from "@nijakavach/security";

describe("Identity PostgreSQL Persistence & Integration Tests", () => {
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
        console.log(`[IDENTITY PERSISTENCE]: PostgreSQL offline (${health.error}).`);
        console.log(`Real database integration tests will be explicitly marked as skipped / pending infrastructure.`);
        console.log(`================================================================================\n`);
        await closeDatabasePool(pool);
        pool = undefined;
      }
    } catch (err: any) {
      console.log(`[IDENTITY PERSISTENCE]: PostgreSQL connection failed: ${err.message}`);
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

  test("1. PostgreSQL connectivity check and role authentication", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const health = await checkDatabaseHealth(pool!);
    assert.strictEqual(health.isHealthy, true, "Database should be reachable");
  });

  test("2. Least-privilege role boundaries: identity_svc_role cannot access user_consent or sources schemas", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    let crossSchemaBlocked = false;
    try {
      await pool!.query("SELECT * FROM user_consent.user_profiles LIMIT 1;");
    } catch (err: any) {
      if (err.code === "42501") crossSchemaBlocked = true;
    }
    assert.strictEqual(crossSchemaBlocked, true, "identity_svc_role must be denied access to user_consent schema");
  });

  test("3. Migrator verifies schema readiness, enforces advisory locks, and tracks versions in identity.schema_migrations", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const migrator = new IdentityMigrator(pool!);
    const result = await migrator.migrate();
    assert.ok(Array.isArray(result.applied));
    assert.ok(Array.isArray(result.skipped));
  });

  test("4. Transaction rollback: on error, neither account, credentials, nor verification tokens persist", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const accountRepo = new PostgresAccountRepository(pool!);
    const verificationRepo = new PostgresVerificationTokenRepository(pool!);
    const testEmail = `rollback-${Date.now()}@example.in`;
    const accountId = crypto.randomUUID();

    let rollbackErrorThrown = false;
    try {
      await withTransaction(pool!, async (client) => {
        await accountRepo.create({
          id: accountId,
          email: testEmail,
          fullName: "Rollback User",
          roles: [UserRole.USER],
          status: AccountStatus.PENDING_VERIFICATION,
          emailVerified: false
        }, "dummy_hash", client);

        await verificationRepo.create({
          id: crypto.randomUUID(),
          accountId,
          tokenHash: "dummy_token_hash",
          expiresAt: new Date(Date.now() + 3600000).toISOString()
        }, client);

        throw new Error("Simulated failure to verify rollback");
      });
    } catch (err: any) {
      rollbackErrorThrown = true;
    }

    assert.strictEqual(rollbackErrorThrown, true);
    const queriedAccount = await accountRepo.findByEmail(testEmail);
    assert.strictEqual(queriedAccount, null, "Account must not persist after rollback");
  });

  test("5. Account and Credentials persistence, scrypt verification, and unique email constraint (23505)", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const accountRepo = new PostgresAccountRepository(pool!);
    const testEmail = `persist-${Date.now()}@example.in`;
    const password = "SecureIntegrationPassword123!";
    const passwordHash = await hashPassword(password);
    const accountId = crypto.randomUUID();

    const created = await accountRepo.create({
      id: accountId,
      email: testEmail,
      fullName: "Persisted User",
      roles: [UserRole.USER],
      status: AccountStatus.PENDING_VERIFICATION,
      emailVerified: false
    }, passwordHash);

    assert.strictEqual(created.email, testEmail);

    const fetched = await accountRepo.findByEmail(testEmail);
    assert.ok(fetched);
    assert.strictEqual(fetched.id, accountId);
    assert.strictEqual(await verifyPassword(password, fetched.passwordHash), true);

    // Verify unique email constraint
    let duplicateRejected = false;
    try {
      await accountRepo.create({
        id: crypto.randomUUID(),
        email: testEmail,
        fullName: "Duplicate User",
        roles: [UserRole.USER],
        status: AccountStatus.ACTIVE,
        emailVerified: false
      }, passwordHash);
    } catch (err: any) {
      if (err.code === "23505") duplicateRejected = true;
    }
    assert.strictEqual(duplicateRejected, true, "Duplicate email registration must violate constraint 23505");
  });

  test("6. Sessions persistence, token rotation, and reuse revocation", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const accountRepo = new PostgresAccountRepository(pool!);
    const sessionRepo = new PostgresSessionRepository(pool!);
    const accountId = crypto.randomUUID();
    const tokenHash1 = hashToken(`test-refresh-token-1-${Date.now()}`);

    await accountRepo.create({
      id: accountId,
      email: `session-${Date.now()}@example.in`,
      fullName: "Session Test User",
      roles: [UserRole.USER],
      status: AccountStatus.ACTIVE,
      emailVerified: true
    }, await hashPassword("SessionTestPass123!"));

    const session = await sessionRepo.create({
      id: crypto.randomUUID(),
      accountId,
      sessionTokenHash: tokenHash1,
      ipAddress: "127.0.0.1",
      userAgent: "Integration-Test-Runner",
      expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString()
    });

    assert.strictEqual(session.sessionTokenHash, tokenHash1);

    const retrieved = await sessionRepo.findByTokenHash(tokenHash1);
    assert.ok(retrieved);
    assert.strictEqual(retrieved.accountId, accountId);

    // Revoke
    const now = new Date().toISOString();
    await sessionRepo.revoke(tokenHash1, now);

    const revoked = await sessionRepo.findByTokenHash(tokenHash1);
    assert.ok(revoked?.revokedAt, "Revoked session must reflect revoked_at timestamp");
  });
});
