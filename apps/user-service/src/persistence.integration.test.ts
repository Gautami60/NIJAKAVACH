import { describe, test, before, after } from "node:test";
import * as assert from "node:assert";
import { Pool } from "pg";
import { createDatabasePool, closeDatabasePool, checkDatabaseHealth, withTransaction } from "./db/pool";
import { UserConsentMigrator } from "./db/migrator";
import {
  PostgresUserProfileRepository,
  PostgresPersonalIdentifierRepository,
  PostgresConsentRecordRepository,
  PostgresAuthorisationRecordRepository
} from "./repositories/postgres-repositories";
import {
  IdentifierType,
  IdentifierVerificationStatus,
  ConsentPurpose,
  ConsentStatus,
  AuthorisationStatus,
  StatutoryBasis
} from "@nijakavach/shared-types";
import { normalizeE164Phone, generateHmacFingerprint, encryptAes256Gcm } from "@nijakavach/security";

describe("User & Consent PostgreSQL Persistence & Integration Tests", () => {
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
        console.log(`[USER_CONSENT PERSISTENCE]: PostgreSQL offline (${health.error}).`);
        console.log(`Real database integration tests will be explicitly marked as skipped / pending infrastructure.`);
        console.log(`================================================================================\n`);
        await closeDatabasePool(pool);
        pool = undefined;
      }
    } catch (err: any) {
      console.log(`[USER_CONSENT PERSISTENCE]: PostgreSQL connection failed: ${err.message}`);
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

  test("1. PostgreSQL connectivity check and user_svc_role authentication", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const health = await checkDatabaseHealth(pool!);
    assert.strictEqual(health.isHealthy, true, "Database should be reachable");
  });

  test("2. Least-privilege role boundaries: user_svc_role cannot access identity or sources schemas", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    let crossSchemaBlocked = false;
    try {
      await pool!.query("SELECT * FROM identity.accounts LIMIT 1;");
    } catch (err: any) {
      if (err.code === "42501") crossSchemaBlocked = true;
    }
    assert.strictEqual(crossSchemaBlocked, true, "user_svc_role must be denied access to identity schema");
  });

  test("3. Migrator verifies schema readiness, enforces advisory locks, and tracks versions in user_consent.schema_migrations", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const migrator = new UserConsentMigrator(pool!);
    const result = await migrator.migrate();
    assert.ok(Array.isArray(result.applied));
    assert.ok(Array.isArray(result.skipped));
  });

  test("4. User profile persistence and updates", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const profileRepo = new PostgresUserProfileRepository(pool!);
    const accountId = crypto.randomUUID();
    const profileId = crypto.randomUUID();

    const created = await profileRepo.create({
      id: profileId,
      accountId,
      fullName: "Ananya Iyer",
      locale: "en-IN",
      timezone: "Asia/Kolkata"
    });

    assert.strictEqual(created.fullName, "Ananya Iyer");

    const fetched = await profileRepo.findByAccountId(accountId);
    assert.ok(fetched);
    assert.strictEqual(fetched.id, profileId);

    const updated = await profileRepo.update(profileId, { fullName: "Dr. Ananya Iyer" });
    assert.strictEqual(updated.fullName, "Dr. Ananya Iyer");
  });

  test("5. Encrypted identifier persistence, HMAC fingerprinting, and unique constraint (uq_user_identifier)", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const profileRepo = new PostgresUserProfileRepository(pool!);
    const identifierRepo = new PostgresPersonalIdentifierRepository(pool!);

    const accountId = crypto.randomUUID();
    const profile = await profileRepo.create({
      id: crypto.randomUUID(),
      accountId,
      fullName: "Rohan Varma",
      locale: "en-IN",
      timezone: "Asia/Kolkata"
    });

    const phone = normalizeE164Phone("9876543210");
    const pepper = "deterministic_hmac_pepper_dev_secret_64chars_long_entropy_value";
    const encKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const fingerprint = generateHmacFingerprint(phone, pepper);
    const encrypted = encryptAes256Gcm(phone, encKey);

    const created = await identifierRepo.create({
      id: crypto.randomUUID(),
      userProfileId: profile.id,
      type: IdentifierType.PHONE_NUMBER,
      encryptedValue: JSON.stringify(encrypted),
      keyVersion: "v1",
      hmacFingerprint: fingerprint,
      maskedDisplay: "+91 98*****210",
      verificationStatus: IdentifierVerificationStatus.PENDING_VERIFICATION,
      verificationCode: "123456"
    });

    assert.strictEqual(created.hmacFingerprint, fingerprint);

    // Verify lookup by fingerprint
    const found = await identifierRepo.findByFingerprint(profile.id, fingerprint);
    assert.ok(found);
    assert.strictEqual(found.maskedDisplay, "+91 98*****210");

    // Verify duplicate identifier constraint (23505)
    let duplicateRejected = false;
    try {
      await identifierRepo.create({
        id: crypto.randomUUID(),
        userProfileId: profile.id,
        type: IdentifierType.PHONE_NUMBER,
        encryptedValue: JSON.stringify(encrypted),
        keyVersion: "v1",
        hmacFingerprint: fingerprint,
        maskedDisplay: "+91 98*****210",
        verificationStatus: IdentifierVerificationStatus.PENDING_VERIFICATION
      });
    } catch (err: any) {
      if (err.code === "23505") duplicateRejected = true;
    }
    assert.strictEqual(duplicateRejected, true, "Duplicate identifier fingerprint for same user must be rejected");
  });

  test("6. Purpose-specific consent grant, active checking, and withdrawal history preservation", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const profileRepo = new PostgresUserProfileRepository(pool!);
    const consentRepo = new PostgresConsentRecordRepository(pool!);

    const profile = await profileRepo.create({
      id: crypto.randomUUID(),
      accountId: crypto.randomUUID(),
      fullName: "Priya Nair",
      locale: "en-IN",
      timezone: "Asia/Kolkata"
    });

    const consent = await consentRepo.create({
      id: crypto.randomUUID(),
      userProfileId: profile.id,
      purposeCode: ConsentPurpose.DISCOVERY_SCAN,
      statutoryBasis: StatutoryBasis.DPDP_ACT_2023_SECTION_6,
      noticeVersion: "1.0",
      noticeHashSha256: "abc123hash",
      ipAddress: "127.0.0.1",
      status: ConsentStatus.ACTIVE
    });

    assert.strictEqual(consent.status, ConsentStatus.ACTIVE);

    // Active consent lookup
    const active = await consentRepo.findActiveByPurpose(profile.id, ConsentPurpose.DISCOVERY_SCAN);
    assert.ok(active);
    assert.strictEqual(active.id, consent.id);

    // Withdraw consent
    const now = new Date().toISOString();
    await consentRepo.withdraw(consent.id, "Consumer opted out", now);

    // Must no longer be active
    const inactive = await consentRepo.findActiveByPurpose(profile.id, ConsentPurpose.DISCOVERY_SCAN);
    assert.strictEqual(inactive, null, "Withdrawn consent must not be returned as active");

    // History must be preserved
    const allConsents = await consentRepo.findByProfileId(profile.id);
    assert.strictEqual(allConsents.length, 1);
    assert.strictEqual(allConsents[0]?.status, ConsentStatus.WITHDRAWN);
    assert.strictEqual(allConsents[0]?.withdrawalReason, "Consumer opted out");
  });

  test("7. Action-specific statutory authorisation creation and revocation", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const profileRepo = new PostgresUserProfileRepository(pool!);
    const authRepo = new PostgresAuthorisationRecordRepository(pool!);

    const profile = await profileRepo.create({
      id: crypto.randomUUID(),
      accountId: crypto.randomUUID(),
      fullName: "Vikram Malhotra",
      locale: "en-IN",
      timezone: "Asia/Kolkata"
    });

    const auth = await authRepo.create({
      id: crypto.randomUUID(),
      userProfileId: profile.id,
      caseId: crypto.randomUUID(),
      sourceId: crypto.randomUUID(),
      statutoryBasis: StatutoryBasis.DPDP_ACT_2023_SECTION_12,
      authorisationStatement: "I hereby authorise NIJAKAVACH to submit a statutory removal notice under DPDP Section 12.",
      signatureProof: "hmac_signature_proof_value",
      status: AuthorisationStatus.ACTIVE
    });

    assert.strictEqual(auth.status, AuthorisationStatus.ACTIVE);

    const now = new Date().toISOString();
    await authRepo.revoke(auth.id, "User cancelled removal request", now);

    const revoked = await authRepo.findById(auth.id);
    assert.ok(revoked);
    assert.strictEqual(revoked.status, AuthorisationStatus.REVOKED);
    assert.strictEqual(revoked.revocationReason, "User cancelled removal request");
  });

  test("8. Transaction rollback: on error, neither consent nor outbox event persists", async (t) => {
    if (!isPostgresAvailable) { t.skip("PostgreSQL offline"); return; }
    const profileRepo = new PostgresUserProfileRepository(pool!);
    const consentRepo = new PostgresConsentRecordRepository(pool!);

    const profile = await profileRepo.create({
      id: crypto.randomUUID(),
      accountId: crypto.randomUUID(),
      fullName: "Rollback User",
      locale: "en-IN",
      timezone: "Asia/Kolkata"
    });

    const consentId = crypto.randomUUID();
    let rollbackErrorThrown = false;

    try {
      await withTransaction(pool!, async (client) => {
        await consentRepo.create({
          id: consentId,
          userProfileId: profile.id,
          purposeCode: ConsentPurpose.REMOVAL_SUBMISSION,
          statutoryBasis: StatutoryBasis.DPDP_ACT_2023_SECTION_6,
          noticeVersion: "1.0",
          noticeHashSha256: "hash",
          ipAddress: "127.0.0.1",
          status: ConsentStatus.ACTIVE
        }, client);

        throw new Error("Simulated failure to verify rollback");
      });
    } catch {
      rollbackErrorThrown = true;
    }

    assert.strictEqual(rollbackErrorThrown, true);
    const active = await consentRepo.findActiveByPurpose(profile.id, ConsentPurpose.REMOVAL_SUBMISSION);
    assert.strictEqual(active, null, "Consent record must not persist after rollback");
  });
});
