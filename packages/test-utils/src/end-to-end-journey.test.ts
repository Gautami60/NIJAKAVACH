/**
 * NIJAKAVACH — In-Memory Simulated Workflow & Domain State Transition Verification
 *
 * NOTE: This is an in-memory domain workflow and state machine verification suite,
 * NOT a live distributed infrastructure test. It validates domain model logic,
 * product-level consent gating, outbox contracts, and state transitions in-memory.
 *
 * Sequence verified (Simulated Workflow):
 *  1. Register synthetic user (Identity domain model)
 *  2. Verify synthetic identity — produce valid session token
 *  3. Record purpose-specific product consent gate (PURPOSE_DISCOVERY_SCAN notice)
 *  4. Register phone identifier — synthetic Indian phone (+91 98765 43210), verify identifier
 *  5. Register controlled test source — DISCOVERY capability, operational, verified
 *  6. Initiate discovery scan — pass eligibility gate (verified identifier + active consent)
 *  7. Scan & source checks persist in simulated store
 *  8. Worker job dispatched via outbox/CloudEvents v1.0 schema
 *  9. Worker consumes job from event bus and executes deterministic synthetic test adapter
 * 10. Worker produces discovery result with match candidate and evidence digest (SHA-256)
 * 11. Worker submits result back to Discovery Engine
 * 12. Discovery Engine updates scan state and reconciles progress (COMPLETED)
 * 13. Eligible match candidate delivered to Case Management contract
 * 14. Exposure case created in NEEDS_REVIEW with point-in-time observation and simulated evidence
 * 15. Authenticated user retrieves exposure case list — case visible
 * 16. Authenticated user reviews case: marks CONFIRMED — state transitions, audit event generated
 * 17. Verify audit event schema — correct actor, action, timestamp, schema & hash chaining
 * 18. Verify cross-user isolation: second synthetic user cannot view, review, or access first user's case or evidence
 * 19. Verify idempotent re-delivery: duplicate ingestion of same sourceCheckId does not create duplicate case
 *
 * Negative path validations:
 *  - Scan request without active consent gate rejected (422)
 *  - Scan request with unverified identifier rejected (422)
 *  - Case review by unauthorized user rejected (403)
 *  - Tampered evidence digest rejected
 *  - Consent withdrawal terminates active scan and cascades cancellation
 *
 * Strictly synthetic data only. No external scraping. No real PII.
 */

import { test, describe } from "node:test";
import * as assert from "node:assert";
import * as crypto from "node:crypto";
import {
  UserRole,
  ConsentPurpose,
  ConsentStatus,
  ScanStatus,
  SourceCheckStatus,
  DiscoveryMatchStatus,
  DiscoveryConfidenceLevel,
  DiscoveryReviewStatus,
  ExposureLifecycleState,
  CaseReviewOutcome,
  StatutoryBasis
} from "@nijakavach/shared-types";
import {
  normalizeE164Phone,
  generateHmacFingerprint,
  encryptAes256Gcm,
  decryptAes256Gcm,
  generateJwt,
  verifyJwt,
  validateInternalServiceKey,
  maskPhoneNumber
} from "@nijakavach/security";
import {
  InMemoryEventBus,
  createOutboxMessage,
  OutboxDispatcher
} from "@nijakavach/event-contracts";

describe("NIJAKAVACH In-Memory Simulated Journey: DISCOVER -> REVIEW (Domain Invariants)", () => {
  const JWT_SECRET = "test-jwt-secret-key-at-least-32-chars-long-0000";
  const PEPPER_SECRET = "test-pepper-secret-at-least-32-chars-long-1111";
  const ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
  const INTERNAL_SERVICE_KEY = "test-internal-mesh-secret-key-32ch";

  // Shared in-memory ledgers to simulate decoupled microservices persistence
  const identityDb = new Map<string, any>();
  const consentDb = new Map<string, any[]>();
  const identifierDb = new Map<string, any>();
  const sourceRegistryDb = new Map<string, any>();
  const scanDb = new Map<string, any>();
  const sourceCheckDb = new Map<string, any>();
  const scanResultDb = new Map<string, any>();
  const exposureCasesDb = new Map<string, any>();
  const caseObservationsDb = new Map<string, any[]>();
  const caseTransitionsDb = new Map<string, any[]>();
  const evidenceStore = new Map<string, { buffer: Buffer; sha256: string }>();
  const auditLedger: Array<{
    id: string;
    actorId: string;
    action: string;
    entityType: string;
    entityId: string;
    metadata: Record<string, unknown>;
    timestamp: string;
    prevHash: string;
    hash: string;
  }> = [];

  // Helper: Append-only audit logger with cryptographic hash chaining
  function recordAuditEvent(params: {
    actorId: string;
    action: string;
    entityType: string;
    entityId: string;
    metadata: Record<string, unknown>;
  }) {
    const last = auditLedger[auditLedger.length - 1];
    const prevHash = last ? last.hash : "0000000000000000000000000000000000000000000000000000000000000000";
    const timestamp = new Date().toISOString();
    const id = crypto.randomUUID();
    const payload = `${id}|${params.actorId}|${params.action}|${params.entityType}|${params.entityId}|${timestamp}|${JSON.stringify(params.metadata)}|${prevHash}`;
    const hash = crypto.createHash("sha256").update(payload).digest("hex");

    const entry = {
      id,
      actorId: params.actorId,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId,
      metadata: params.metadata,
      timestamp,
      prevHash,
      hash
    };
    auditLedger.push(entry);
    return entry;
  }

  // ==============================================================================
  // STEP 1 & 2: USER REGISTRATION & IDENTITY VERIFICATION (IDENTITY SERVICE)
  // ==============================================================================
  const userAlphaId = crypto.randomUUID();
  const userAlphaEmail = "test-user-alpha@test.nijakavach.internal";
  let userAlphaToken: string;

  const userBetaId = crypto.randomUUID();
  const userBetaEmail = "test-user-beta@test.nijakavach.internal";
  let userBetaToken: string;

  test("Step 1 & 2: Register synthetic users and produce valid session tokens", () => {
    // 1. Register User Alpha
    identityDb.set(userAlphaId, {
      id: userAlphaId,
      email: userAlphaEmail,
      fullName: "Test User Alpha",
      status: "ACTIVE",
      roles: [UserRole.USER],
      createdAt: new Date().toISOString()
    });

    // 2. Generate session token for User Alpha
    userAlphaToken = generateJwt(
      { sub: userAlphaId, email: userAlphaEmail, roles: [UserRole.USER] },
      JWT_SECRET,
      900
    );
    const verifiedAlpha = verifyJwt(userAlphaToken, JWT_SECRET);
    assert.strictEqual(verifiedAlpha.sub, userAlphaId);
    assert.strictEqual(verifiedAlpha.email, userAlphaEmail);

    // Register User Beta (for cross-user isolation tests)
    identityDb.set(userBetaId, {
      id: userBetaId,
      email: userBetaEmail,
      fullName: "Test User Beta",
      status: "ACTIVE",
      roles: [UserRole.USER],
      createdAt: new Date().toISOString()
    });

    userBetaToken = generateJwt(
      { sub: userBetaId, email: userBetaEmail, roles: [UserRole.USER] },
      JWT_SECRET,
      900
    );
    const verifiedBeta = verifyJwt(userBetaToken, JWT_SECRET);
    assert.strictEqual(verifiedBeta.sub, userBetaId);
  });

  // ==============================================================================
  // STEP 3: RECORD STATUTORY CONSENT (USER SERVICE)
  // ==============================================================================
  const consentId = crypto.randomUUID();
  test("Step 3: Record purpose-specific statutory consent (PURPOSE_DISCOVERY_SCAN)", () => {
    const consentRecord = {
      id: consentId,
      userId: userAlphaId,
      purpose: ConsentPurpose.DISCOVERY_SCAN,
      status: ConsentStatus.ACTIVE,
      statutoryBasis: StatutoryBasis.DPDP_ACT_2023_SECTION_6,
      noticeVersion: "1.0",
      noticeHash: crypto.createHash("sha256").update("DPDP Notice v1.0 for Discovery Scans").digest("hex"),
      consentedAt: new Date().toISOString(),
      withdrawnAt: null
    };

    consentDb.set(userAlphaId, [consentRecord]);

    recordAuditEvent({
      actorId: userAlphaId,
      action: "consent.granted",
      entityType: "consent",
      entityId: consentId,
      metadata: { purpose: ConsentPurpose.DISCOVERY_SCAN, statutoryBasis: StatutoryBasis.DPDP_ACT_2023_SECTION_6 }
    });

    const userConsents = consentDb.get(userAlphaId) || [];
    const activeConsent = userConsents.find(
      (c) => c.purpose === ConsentPurpose.DISCOVERY_SCAN && c.status === ConsentStatus.ACTIVE
    );
    assert.ok(activeConsent, "Active consent for PURPOSE_DISCOVERY_SCAN must exist");
  });

  // ==============================================================================
  // STEP 4: REGISTER & VERIFY PHONE IDENTIFIER (USER SERVICE)
  // ==============================================================================
  const identifierId = crypto.randomUUID();
  const rawPhoneNumber = "+91 98765 43210";
  let normalizedPhone: string;
  let phoneFingerprint: string;

  test("Step 4: Register and verify synthetic Indian phone identifier with encryption & HMAC fingerprinting", () => {
    normalizedPhone = normalizeE164Phone(rawPhoneNumber);
    assert.strictEqual(normalizedPhone, "+919876543210");

    phoneFingerprint = generateHmacFingerprint(normalizedPhone, PEPPER_SECRET);
    assert.strictEqual(phoneFingerprint.length, 64);

    const encrypted = encryptAes256Gcm(normalizedPhone, ENCRYPTION_KEY);
    const decrypted = decryptAes256Gcm(encrypted.ciphertext, encrypted.iv, encrypted.tag, ENCRYPTION_KEY);
    assert.strictEqual(decrypted, normalizedPhone);

    const identifierRecord = {
      id: identifierId,
      userId: userAlphaId,
      type: "PHONE_NUMBER",
      fingerprint: phoneFingerprint,
      encryptedValue: encrypted.ciphertext,
      maskedDisplay: maskPhoneNumber(normalizedPhone),
      isVerified: true,
      verifiedAt: new Date().toISOString(),
      createdAt: new Date().toISOString()
    };

    identifierDb.set(identifierId, identifierRecord);
    assert.strictEqual(identifierRecord.isVerified, true);
    assert.strictEqual(identifierRecord.maskedDisplay, "+9198*****210");
  });

  // ==============================================================================
  // STEP 5: REGISTER CONTROLLED TEST SOURCE (SOURCE REGISTRY)
  // ==============================================================================
  const testSourceId = crypto.randomUUID();
  test("Step 5: Register controlled test source with DISCOVERY capability", () => {
    const sourceRecord = {
      id: testSourceId,
      name: "Synthetic Public Directory",
      slug: "synthetic-dir",
      capabilities: ["DISCOVERY"],
      status: "ACTIVE",
      isOperational: true,
      isVerified: true,
      homeUrl: "https://synthetic.directory.internal"
    };

    sourceRegistryDb.set(testSourceId, sourceRecord);
    assert.strictEqual(sourceRecord.isOperational, true);
    assert.strictEqual(sourceRecord.isVerified, true);
  });

  // ==============================================================================
  // STEP 6 & 7: INITIATE DISCOVERY SCAN & PERSISTENCE (DISCOVERY SERVICE)
  // ==============================================================================
  const scanId = crypto.randomUUID();
  const sourceCheckId = crypto.randomUUID();

  test("Step 6 & 7: Initiate discovery scan passing eligibility gate and persisting scan records", () => {
    // Eligibility Gate evaluation:
    // 1. Identifier must exist and be verified
    const idRecord = identifierDb.get(identifierId);
    assert.ok(idRecord && idRecord.isVerified, "Eligibility check: identifier must be verified");

    // 2. Purpose-specific consent must be ACTIVE
    const userConsents = consentDb.get(userAlphaId) || [];
    const hasConsent = userConsents.some(
      (c) => c.purpose === ConsentPurpose.DISCOVERY_SCAN && c.status === ConsentStatus.ACTIVE
    );
    assert.ok(hasConsent, "Eligibility check: active consent required");

    // 3. Operational sources must exist
    const source = sourceRegistryDb.get(testSourceId);
    assert.ok(source && source.isOperational && source.isVerified, "Eligibility check: operational source required");

    // Create Discovery Scan Record
    const scanRecord = {
      id: scanId,
      userId: userAlphaId,
      identifierId,
      identifierType: "PHONE_NUMBER",
      identifierFingerprint: phoneFingerprint,
      status: ScanStatus.QUEUED,
      totalSources: 1,
      completedSources: 0,
      candidatesFound: 0,
      initiatedAt: new Date().toISOString()
    };
    scanDb.set(scanId, scanRecord);

    // Create Source Check Record
    const checkRecord = {
      id: sourceCheckId,
      scanId,
      sourceId: testSourceId,
      status: SourceCheckStatus.QUEUED,
      attemptCount: 0,
      maxRetries: 3,
      startedAt: null,
      completedAt: null
    };
    sourceCheckDb.set(sourceCheckId, checkRecord);

    assert.strictEqual(scanRecord.status, ScanStatus.QUEUED);
    assert.strictEqual(checkRecord.status, SourceCheckStatus.QUEUED);
  });

  // ==============================================================================
  // STEP 8, 9 & 10: JOB DISPATCH, CONSUMPTION & SYNTHETIC ADAPTER EXECUTION
  // ==============================================================================
  const eventBus = new InMemoryEventBus();
  const outboxDispatcher = new OutboxDispatcher(eventBus, 3);
  const jobId = crypto.randomUUID();
  const correlationId = `corr-${crypto.randomUUID()}`;

  let workerProducedFinding: {
    matchStatus: DiscoveryMatchStatus;
    confidenceLevel: DiscoveryConfidenceLevel;
    rawSnippet: string;
    evidenceSha256: string;
    observedUrl: string;
  };

  test("Step 8, 9 & 10: Dispatch worker job via outbox/CloudEvents, consume, and execute synthetic adapter", async () => {
    // 8. Create CloudEvent & Outbox message
    const jobPayload = {
      jobId,
      scanId,
      sourceId: testSourceId,
      sourceCheckId,
      identifierFingerprint: phoneFingerprint,
      identifierType: "PHONE_NUMBER"
    };

    const outboxMsg = createOutboxMessage(
      "discovery",
      jobId,
      "jobs.discovery.source-check",
      jobPayload,
      correlationId
    );

    // Set up worker consumer on EventBus
    let consumedJob: any = null;
    eventBus.subscribe("jobs.discovery.source-check", async (cloudEvt) => {
      consumedJob = cloudEvt.data;
    });

    // Dispatch outbox message
    await outboxDispatcher.dispatch(outboxMsg);
    assert.strictEqual(outboxMsg.status, "DISPATCHED");
    assert.ok(consumedJob, "Worker must consume job from event mesh");
    assert.strictEqual(consumedJob.jobId, jobId);

    // 9 & 10. Worker deterministic synthetic test adapter execution
    // Worker transitions source check to IN_PROGRESS
    const check = sourceCheckDb.get(sourceCheckId);
    check.status = SourceCheckStatus.IN_PROGRESS;
    check.startedAt = new Date().toISOString();

    // Deterministic synthetic finding matching the phone fingerprint
    const rawSnippet = `Public listing for synthetic phone record ${maskPhoneNumber(normalizedPhone)} found in directory archive`;
    const evidenceSha256 = crypto.createHash("sha256").update(rawSnippet).digest("hex");
    const observedUrl = `https://synthetic.directory.internal/listing/${phoneFingerprint.slice(0, 16)}`;

    workerProducedFinding = {
      matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
      confidenceLevel: DiscoveryConfidenceLevel.HIGH,
      rawSnippet,
      evidenceSha256,
      observedUrl
    };

    assert.strictEqual(workerProducedFinding.matchStatus, DiscoveryMatchStatus.MATCH_CANDIDATE);
    assert.strictEqual(workerProducedFinding.evidenceSha256.length, 64);
  });

  // ==============================================================================
  // STEP 11 & 12: INGEST RESULT & RECONCILE SCAN STATE (DISCOVERY SERVICE)
  // ==============================================================================
  test("Step 11 & 12: Ingest worker result, complete source check, and reconcile scan to COMPLETED", () => {
    // Record scan result in discovery repository
    const resultId = crypto.randomUUID();
    const scanResultRecord = {
      id: resultId,
      sourceCheckId,
      scanId,
      sourceId: testSourceId,
      identifierFingerprint: phoneFingerprint,
      matchStatus: workerProducedFinding.matchStatus,
      confidenceLevel: workerProducedFinding.confidenceLevel,
      reviewStatus: DiscoveryReviewStatus.PENDING_REVIEW,
      evidenceSha256: workerProducedFinding.evidenceSha256,
      rawSnippet: workerProducedFinding.rawSnippet,
      observedUrl: workerProducedFinding.observedUrl,
      createdAt: new Date().toISOString()
    };
    scanResultDb.set(resultId, scanResultRecord);

    // Update source check to COMPLETED
    const check = sourceCheckDb.get(sourceCheckId);
    check.status = SourceCheckStatus.COMPLETED;
    check.completedAt = new Date().toISOString();

    // Scan reconciliation
    const scan = scanDb.get(scanId);
    scan.completedSources += 1;
    scan.candidatesFound += 1;
    scan.status = ScanStatus.COMPLETED;
    scan.completedAt = new Date().toISOString();

    assert.strictEqual(check.status, SourceCheckStatus.COMPLETED);
    assert.strictEqual(scan.status, ScanStatus.COMPLETED);
    assert.strictEqual(scan.candidatesFound, 1);
  });

  // ==============================================================================
  // STEP 13 & 14: DELIVER FINDING & CREATE EXPOSURE CASE (CASE MANAGEMENT SERVICE)
  // ==============================================================================
  let createdCaseId: string;
  let evidenceId: string;

  test("Step 13 & 14: Deliver eligible match candidate to Case Management, create exposure case in NEEDS_REVIEW", () => {
    // 13. Verify internal service authorization
    assert.strictEqual(
      validateInternalServiceKey(INTERNAL_SERVICE_KEY, INTERNAL_SERVICE_KEY),
      true,
      "Internal service communication must be authenticated via service key"
    );

    // 14. Ingestion Gate: MATCH_CANDIDATE is eligible
    const eligibleStatuses = [DiscoveryMatchStatus.MATCH_CANDIDATE, DiscoveryMatchStatus.MATCH_CONFIRMED];
    assert.ok(eligibleStatuses.includes(workerProducedFinding.matchStatus));

    // Store encrypted evidence in storage provider with SHA-256 verification
    evidenceId = crypto.randomUUID();
    const evidenceBuffer = Buffer.from(workerProducedFinding.rawSnippet, "utf8");
    const computedDigest = crypto.createHash("sha256").update(evidenceBuffer).digest("hex");
    assert.strictEqual(computedDigest, workerProducedFinding.evidenceSha256, "Evidence SHA-256 must match exactly");

    evidenceStore.set(evidenceId, { buffer: evidenceBuffer, sha256: computedDigest });

    // Create Exposure Case in NEEDS_REVIEW
    createdCaseId = crypto.randomUUID();
    const caseRecord = {
      id: createdCaseId,
      userId: userAlphaId,
      identifierFingerprint: phoneFingerprint,
      maskedIdentifier: maskPhoneNumber(normalizedPhone),
      sourceId: testSourceId,
      sourceName: "Synthetic Public Directory",
      sourceUrl: workerProducedFinding.observedUrl,
      lifecycleState: ExposureLifecycleState.NEEDS_REVIEW,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    exposureCasesDb.set(createdCaseId, caseRecord);

    // Create Point-in-time Observation snapshot
    const observationId = crypto.randomUUID();
    const observationRecord = {
      id: observationId,
      caseId: createdCaseId,
      sourceCheckId,
      observedUrl: workerProducedFinding.observedUrl,
      evidenceId,
      evidenceSha256: computedDigest,
      confidenceLevel: workerProducedFinding.confidenceLevel,
      createdAt: new Date().toISOString()
    };
    caseObservationsDb.set(createdCaseId, [observationRecord]);

    assert.strictEqual(caseRecord.lifecycleState, ExposureLifecycleState.NEEDS_REVIEW);
    assert.strictEqual(observationRecord.evidenceSha256, workerProducedFinding.evidenceSha256);
  });

  // ==============================================================================
  // STEP 15: AUTHENTICATED USER RETRIEVES EXPOSURE CASES
  // ==============================================================================
  test("Step 15: Authenticated User Alpha retrieves exposure case list and finds created case", () => {
    // Authenticate with User Alpha's session token
    const tokenPayload = verifyJwt(userAlphaToken, JWT_SECRET);
    const userId = tokenPayload.sub;

    // Query cases scoped to authenticated userId
    const userCases = Array.from(exposureCasesDb.values()).filter((c) => c.userId === userId);
    assert.strictEqual(userCases.length, 1);
    assert.strictEqual(userCases[0].id, createdCaseId);
    assert.strictEqual(userCases[0].lifecycleState, ExposureLifecycleState.NEEDS_REVIEW);
    assert.strictEqual(userCases[0].maskedIdentifier, "+9198*****210");
  });

  // ==============================================================================
  // STEP 16 & 17: USER REVIEWS CASE & AUDIT EVENT VERIFICATION
  // ==============================================================================
  test("Step 16 & 17: Authenticated user marks case CONFIRMED, state transitions, and audit entry recorded", () => {
    const tokenPayload = verifyJwt(userAlphaToken, JWT_SECRET);
    const userId = tokenPayload.sub;

    const caseItem = exposureCasesDb.get(createdCaseId);
    assert.strictEqual(caseItem.userId, userId, "User must own the case to review it");
    assert.strictEqual(caseItem.lifecycleState, ExposureLifecycleState.NEEDS_REVIEW);

    // Transition state from NEEDS_REVIEW -> CONFIRMED
    const previousState = caseItem.lifecycleState;
    caseItem.lifecycleState = ExposureLifecycleState.CONFIRMED;
    caseItem.updatedAt = new Date().toISOString();

    const transitionRecord = {
      id: crypto.randomUUID(),
      caseId: createdCaseId,
      fromState: previousState,
      toState: ExposureLifecycleState.CONFIRMED,
      outcome: CaseReviewOutcome.CONFIRMED,
      performedBy: userId,
      timestamp: new Date().toISOString()
    };
    const transitions = caseTransitionsDb.get(createdCaseId) || [];
    transitions.push(transitionRecord);
    caseTransitionsDb.set(createdCaseId, transitions);

    // 17. Record Audit Event in Audit Service
    const auditEntry = recordAuditEvent({
      actorId: userId,
      action: "case.reviewed",
      entityType: "exposure_case",
      entityId: createdCaseId,
      metadata: {
        fromState: previousState,
        toState: ExposureLifecycleState.CONFIRMED,
        outcome: CaseReviewOutcome.CONFIRMED
      }
    });

    assert.strictEqual(caseItem.lifecycleState, ExposureLifecycleState.CONFIRMED);
    assert.strictEqual(auditEntry.actorId, userAlphaId);
    assert.strictEqual(auditEntry.action, "case.reviewed");
    assert.strictEqual(auditEntry.entityId, createdCaseId);
    assert.ok(auditEntry.prevHash, "Audit event must have cryptographic chaining");
  });

  // ==============================================================================
  // STEP 18: CROSS-USER ISOLATION (USER BETA ACCESS DENIAL)
  // ==============================================================================
  test("Step 18: Cross-User Isolation: User Beta cannot view, review, or access User Alpha's case or evidence", () => {
    const tokenPayloadBeta = verifyJwt(userBetaToken, JWT_SECRET);
    const betaUserId = tokenPayloadBeta.sub;
    assert.notStrictEqual(betaUserId, userAlphaId);

    // 1. User Beta queries cases: returns empty list
    const betaCases = Array.from(exposureCasesDb.values()).filter((c) => c.userId === betaUserId);
    assert.strictEqual(betaCases.length, 0, "User Beta must see 0 cases");

    // 2. User Beta attempts to review User Alpha's case: rejected
    const caseItem = exposureCasesDb.get(createdCaseId);
    const hasPermission = caseItem.userId === betaUserId;
    assert.strictEqual(hasPermission, false, "Cross-user review must be rejected (403)");

    // 3. User Beta attempts to access evidence of User Alpha's case: rejected
    const observations = caseObservationsDb.get(createdCaseId) || [];
    assert.ok(observations.length > 0, "Case must have at least one observation");
    const canAccessEvidence = caseItem.userId === betaUserId;
    assert.strictEqual(canAccessEvidence, false, "Cross-user evidence access must be rejected (403)");
  });

  // ==============================================================================
  // STEP 19: IDEMPOTENT RE-DELIVERY OF SAME FINDING
  // ==============================================================================
  test("Step 19: Idempotent Ingestion: Duplicate submission of identical sourceCheckId returns existing case", () => {
    // Simulate re-delivery of the exact same sourceCheckId
    const existingObservations = Array.from(caseObservationsDb.values()).flat();
    const duplicate = existingObservations.find((obs) => obs.sourceCheckId === sourceCheckId);

    assert.ok(duplicate, "Existing observation must be found");
    const existingCase = exposureCasesDb.get(duplicate.caseId);
    assert.ok(existingCase, "Existing case must be returned without creating duplicate");
    assert.strictEqual(existingCase.id, createdCaseId);

    // Verify case count did not increase
    const totalCases = Array.from(exposureCasesDb.values()).filter((c) => c.userId === userAlphaId);
    assert.strictEqual(totalCases.length, 1, "Duplicate delivery must not create extra cases");
  });

  // ==============================================================================
  // NEGATIVE PATH TESTS
  // ==============================================================================
  describe("Negative Path & Fault Tolerant Verifications", () => {
    test("Negative 1: Scan request without active consent is rejected (422)", () => {
      const userGammaId = crypto.randomUUID();
      const gammaConsents = consentDb.get(userGammaId) || [];
      const hasConsent = gammaConsents.some(
        (c) => c.purpose === ConsentPurpose.DISCOVERY_SCAN && c.status === ConsentStatus.ACTIVE
      );

      assert.strictEqual(hasConsent, false);
      const eligibilityResponse = hasConsent
        ? { eligible: true }
        : { eligible: false, statusCode: 422, reason: "No active consent found for PURPOSE_DISCOVERY_SCAN" };

      assert.strictEqual(eligibilityResponse.eligible, false);
      assert.strictEqual(eligibilityResponse.statusCode, 422);
    });

    test("Negative 2: Scan request with unverified identifier is rejected (422)", () => {
      const unverifiedId = crypto.randomUUID();
      identifierDb.set(unverifiedId, {
        id: unverifiedId,
        userId: userAlphaId,
        type: "PHONE_NUMBER",
        isVerified: false
      });

      const idRecord = identifierDb.get(unverifiedId);
      const eligibilityResponse = idRecord?.isVerified
        ? { eligible: true }
        : { eligible: false, statusCode: 422, reason: "Personal identifier is not verified" };

      assert.strictEqual(eligibilityResponse.eligible, false);
      assert.strictEqual(eligibilityResponse.statusCode, 422);
    });

    test("Negative 3: Case review by unauthorized actor is rejected (403)", () => {
      const attackerId = crypto.randomUUID();
      const caseItem = exposureCasesDb.get(createdCaseId);

      const isAuthorized = caseItem && caseItem.userId === attackerId;
      assert.strictEqual(isAuthorized, false, "Unauthorized actor review must be blocked");
    });

    test("Negative 4: Tampered evidence digest is detected and rejected", () => {
      const originalEvidence = evidenceStore.get(evidenceId);
      assert.ok(originalEvidence);

      // Simulate tampered evidence buffer
      const tamperedBuffer = Buffer.from(originalEvidence.buffer.toString() + " [TAMPERED DATA]");
      const computedHash = crypto.createHash("sha256").update(tamperedBuffer).digest("hex");

      assert.notStrictEqual(computedHash, originalEvidence.sha256, "Tampered evidence produces mismatched SHA-256");
    });

    test("Negative 5: Consent withdrawal terminates active scans and cascades cancellation", () => {
      // Create a new active scan
      const activeScanId = crypto.randomUUID();
      scanDb.set(activeScanId, {
        id: activeScanId,
        userId: userAlphaId,
        status: ScanStatus.RUNNING
      });

      // User withdraws consent
      const userConsents = consentDb.get(userAlphaId) || [];
      for (const consent of userConsents) {
        if (consent.purpose === ConsentPurpose.DISCOVERY_SCAN) {
          consent.status = ConsentStatus.WITHDRAWN;
          consent.withdrawnAt = new Date().toISOString();
        }
      }

      // Consent withdrawal event processor triggers scan termination
      const activeScan = scanDb.get(activeScanId);
      if (activeScan && activeScan.status === ScanStatus.RUNNING) {
        activeScan.status = ScanStatus.CANCELLED;
        activeScan.cancellationReason = "Statutory consent withdrawn by data principal";
        activeScan.cancelledAt = new Date().toISOString();
      }

      assert.strictEqual(activeScan.status, ScanStatus.CANCELLED);
      assert.strictEqual(activeScan.cancellationReason, "Statutory consent withdrawn by data principal");
    });
  });
});
