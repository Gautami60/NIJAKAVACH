import { describe, test, before, after } from "node:test";
import * as assert from "node:assert";
import * as http from "node:http";
import * as crypto from "node:crypto";
import { createCaseManagementServer } from "./main";
import {
  ExposureLifecycleState,
  DiscoveryMatchStatus,
  DiscoveryConfidenceLevel,
  CaseReviewOutcome
} from "@nijakavach/shared-types";
import { CaseStateMachine, InvalidCaseStateTransitionError } from "./services/case-state-machine";
import { MemoryEvidenceStorageProvider } from "./storage/memory-storage";
import { MemoryAuditClient } from "./services/audit-client";

describe("Exposure Case Management & Evidence Review Pipeline Tests", () => {
  let server: http.Server;
  let closeServer: () => Promise<void>;
  let baseUrl: string;
  let storageProvider: MemoryEvidenceStorageProvider;
  let auditClient: MemoryAuditClient;

  const internalKey = "test-internal-api-key-32-chars-long";
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();

  const sourceId1 = crypto.randomUUID();
  const sourceId2 = crypto.randomUUID();

  const phoneFingerprintA = crypto.createHash("sha256").update("+919876543210").digest("hex");
  const phoneFingerprintB = crypto.createHash("sha256").update("+919988776655").digest("hex");

  before(async () => {
    storageProvider = new MemoryEvidenceStorageProvider();
    auditClient = new MemoryAuditClient();

    const app = createCaseManagementServer({
      internalApiKey: internalKey,
      usePostgres: false,
      storageProvider,
      auditClient
    });

    server = app.server;
    closeServer = app.close;

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    const addr = server.address() as any;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (closeServer) {
      await closeServer();
    }
  });

  async function request(
    path: string,
    options: {
      method?: string;
      headers?: Record<string, string>;
      body?: unknown;
    } = {}
  ) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: options.method || "GET",
      headers: {
        "Content-Type": "application/json",
        ...options.headers
      },
      body: options.body ? JSON.stringify(options.body) : undefined
    });

    const contentType = res.headers.get("content-type") || "";
    let body: any;
    if (contentType.includes("application/json")) {
      body = await res.json().catch(() => ({}));
    } else {
      body = await res.text();
    }

    return { status: res.status, headers: res.headers, body };
  }

  // =========================================================================
  // 1. STATE MACHINE & TRANSITIONS
  // =========================================================================

  test("1. Case State Machine permits legal transitions and rejects illegal transitions", () => {
    // Legal transitions
    assert.strictEqual(
      CaseStateMachine.canTransition(ExposureLifecycleState.NEEDS_REVIEW, ExposureLifecycleState.CONFIRMED),
      true
    );
    assert.strictEqual(
      CaseStateMachine.canTransition(ExposureLifecycleState.NEEDS_REVIEW, ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE),
      true
    );
    assert.strictEqual(
      CaseStateMachine.canTransition(ExposureLifecycleState.NEEDS_REVIEW, ExposureLifecycleState.UNCERTAIN),
      true
    );
    assert.strictEqual(
      CaseStateMachine.canTransition(ExposureLifecycleState.UNCERTAIN, ExposureLifecycleState.CONFIRMED),
      true
    );
    assert.strictEqual(
      CaseStateMachine.canTransition(ExposureLifecycleState.UNCERTAIN, ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE),
      true
    );

    // Idempotent re-submission
    assert.strictEqual(
      CaseStateMachine.canTransition(ExposureLifecycleState.CONFIRMED, ExposureLifecycleState.CONFIRMED),
      true
    );
    assert.strictEqual(
      CaseStateMachine.canTransition(ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE, ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE),
      true
    );

    // Illegal transitions
    assert.strictEqual(
      CaseStateMachine.canTransition(ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE, ExposureLifecycleState.CONFIRMED),
      false
    );
    assert.throws(() => {
      CaseStateMachine.validateTransition(
        ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE,
        ExposureLifecycleState.CONFIRMED
      );
    }, InvalidCaseStateTransitionError);
  });

  // =========================================================================
  // 2. INGESTION & ELIGIBILITY GATE
  // =========================================================================

  test("2. Internal API key protection: Ingest endpoint requires valid internal service key (403)", async () => {
    const res = await request("/v1/cases/ingest", {
      method: "POST",
      headers: {
        "X-Internal-Service-Key": "invalid-or-missing-key"
      },
      body: {}
    });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.body.error.code, "FORBIDDEN");
  });

  test("3. Ingestion Eligibility Gate: Rejects ineligible discovery match status (422)", async () => {
    const ineligibleStatuses = [
      DiscoveryMatchStatus.NO_MATCH,
      DiscoveryMatchStatus.UNABLE_TO_VERIFY,
      DiscoveryMatchStatus.SOURCE_UNAVAILABLE,
      DiscoveryMatchStatus.SOURCE_RESTRICTED,
      DiscoveryMatchStatus.EXECUTION_FAILED
    ];

    for (const status of ineligibleStatuses) {
      const res = await request("/v1/cases/ingest", {
        method: "POST",
        headers: { "X-Internal-Service-Key": internalKey },
        body: {
          scanId: crypto.randomUUID(),
          sourceCheckId: crypto.randomUUID(),
          userId: userA,
          identifierFingerprint: phoneFingerprintA,
          maskedIdentifier: "+91 98*****210",
          sourceId: sourceId1,
          sourceName: "India Directory Alpha",
          sourceUrl: "https://alpha.example.in/listing/98210",
          matchStatus: status,
          confidenceLevel: DiscoveryConfidenceLevel.EXACT,
          evidenceSha256: crypto.createHash("sha256").update("dummy").digest("hex"),
          safeMetadata: {}
        }
      });
      assert.strictEqual(res.status, 422, `Status ${status} should be rejected with 422`);
      assert.strictEqual(res.body.error.code, "INELIGIBLE_MATCH_STATUS");
    }
  });

  let createdCaseId1: string;
  let sourceCheckId1: string;
  let evidenceDigest1: string;
  const evidenceContent1 = JSON.stringify({ listingId: "alpha-98210", phone: "+91 98*****210", tag: "business" });

  test("4. Eligible candidate creates new exposure case in NEEDS_REVIEW with point-in-time observation", async () => {
    sourceCheckId1 = crypto.randomUUID();
    evidenceDigest1 = crypto.createHash("sha256").update(evidenceContent1).digest("hex");

    const res = await request("/v1/cases/ingest", {
      method: "POST",
      headers: { "X-Internal-Service-Key": internalKey },
      body: {
        scanId: crypto.randomUUID(),
        sourceCheckId: sourceCheckId1,
        userId: userA,
        identifierFingerprint: phoneFingerprintA,
        maskedIdentifier: "+91 98*****210",
        sourceId: sourceId1,
        sourceName: "India Directory Alpha",
        sourceUrl: "https://alpha.example.in/listing/98210",
        matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
        confidenceLevel: DiscoveryConfidenceLevel.EXACT,
        evidenceSha256: evidenceDigest1,
        evidenceData: evidenceContent1,
        contentType: "application/json",
        safeMetadata: { category: "PUBLIC_DIRECTORY" }
      }
    });

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.success, true);
    assert.strictEqual(res.body.data.isNewCase, true);
    assert.strictEqual(res.body.data.case.state, ExposureLifecycleState.NEEDS_REVIEW);
    assert.strictEqual(res.body.data.case.userId, userA);
    assert.strictEqual(res.body.data.case.maskedIdentifier, "+91 98*****210");
    assert.strictEqual(res.body.data.observation.matchStatus, DiscoveryMatchStatus.MATCH_CANDIDATE);
    assert.strictEqual(res.body.data.observation.evidenceDigestSha256, evidenceDigest1);

    createdCaseId1 = res.body.data.case.id;

    // Verify audit client logged CASE_CREATED and OBSERVATION_INGESTED
    const createdEvent = auditClient.recordedEvents.find(
      (e) => e.action === "CASE_CREATED" && e.entityId === createdCaseId1
    );
    assert.ok(createdEvent, "Audit log CASE_CREATED must exist");
  });

  test("5. Idempotent Ingestion: Duplicate submission of identical sourceCheckId returns existing case (200)", async () => {
    const res = await request("/v1/cases/ingest", {
      method: "POST",
      headers: { "X-Internal-Service-Key": internalKey },
      body: {
        scanId: crypto.randomUUID(),
        sourceCheckId: sourceCheckId1, // Same checkId as test 4
        userId: userA,
        identifierFingerprint: phoneFingerprintA,
        maskedIdentifier: "+91 98*****210",
        sourceId: sourceId1,
        sourceName: "India Directory Alpha",
        sourceUrl: "https://alpha.example.in/listing/98210",
        matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
        evidenceSha256: evidenceDigest1
      }
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.isDuplicate, true);
    assert.strictEqual(res.body.data.case.id, createdCaseId1);
  });

  test("6. Repeated observation on same source/identifier adds new observation without overwriting history", async () => {
    const secondCheckId = crypto.randomUUID();
    const secondEvidence = JSON.stringify({ recheck: true, active: true });
    const secondDigest = crypto.createHash("sha256").update(secondEvidence).digest("hex");

    const res = await request("/v1/cases/ingest", {
      method: "POST",
      headers: { "X-Internal-Service-Key": internalKey },
      body: {
        scanId: crypto.randomUUID(),
        sourceCheckId: secondCheckId,
        userId: userA,
        identifierFingerprint: phoneFingerprintA, // Same user and fingerprint!
        maskedIdentifier: "+91 98*****210",
        sourceId: sourceId1,
        sourceName: "India Directory Alpha",
        sourceUrl: "https://alpha.example.in/listing/98210",
        matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
        evidenceSha256: secondDigest,
        evidenceData: secondEvidence
      }
    });

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.data.isNewCase, false);
    assert.strictEqual(res.body.data.case.id, createdCaseId1, "Should reuse the existing case ID");

    // Retrieve case details to verify multiple observations exist
    const detailRes = await request(`/v1/cases/${createdCaseId1}`, {
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      }
    });
    assert.strictEqual(detailRes.status, 200);
    assert.strictEqual(detailRes.body.data.observations.length, 2, "Must hold 2 distinct historical observations");
  });

  // =========================================================================
  // 3. SECURITY & OWNERSHIP CONTROLS (IDOR Protection)
  // =========================================================================

  test("7. Cross-User Isolation: User B cannot list or view User A's cases", async () => {
    // User B lists cases: must see 0 cases
    const listRes = await request("/v1/cases", {
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userB
      }
    });
    assert.strictEqual(listRes.status, 200);
    assert.strictEqual(listRes.body.data.length, 0);

    // User B tries to view User A's case detail directly: 403 Forbidden
    const detailRes = await request(`/v1/cases/${createdCaseId1}`, {
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userB
      }
    });
    assert.strictEqual(detailRes.status, 403);
    assert.strictEqual(detailRes.body.error.code, "FORBIDDEN");
  });

  test("8. Cross-User Review Guard: User B cannot review User A's case (403)", async () => {
    const res = await request(`/v1/cases/${createdCaseId1}/review`, {
      method: "POST",
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userB
      },
      body: {
        reviewOutcome: CaseReviewOutcome.CONFIRMED
      }
    });
    assert.strictEqual(res.status, 403);
  });

  test("9. Missing authenticated user context returns 401 Unauthorized", async () => {
    const res = await request(`/v1/cases/${createdCaseId1}`, {
      headers: {
        "X-Internal-Service-Key": internalKey
        // Missing X-User-Id
      }
    });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.error.code, "UNAUTHORIZED");
  });

  // =========================================================================
  // 4. USER REVIEW WORKFLOW
  // =========================================================================

  test("10. User reviews case as UNCERTAIN: updates state and preserves transition in history", async () => {
    const res = await request(`/v1/cases/${createdCaseId1}/review`, {
      method: "POST",
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      },
      body: {
        reviewOutcome: CaseReviewOutcome.UNCERTAIN,
        reason: "The name matches but the address is unfamiliar"
      }
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.state, ExposureLifecycleState.UNCERTAIN);
    assert.strictEqual(res.body.data.reviewedBy, userA);

    // Verify history recorded
    const detailRes = await request(`/v1/cases/${createdCaseId1}`, {
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      }
    });
    const history = detailRes.body.data.history;
    const uncertainTransition = history.find((h: any) => h.toState === ExposureLifecycleState.UNCERTAIN);
    assert.ok(uncertainTransition, "History must record transition to UNCERTAIN");
  });

  test("11. User re-reviews UNCERTAIN case to CONFIRMED: state transitions successfully", async () => {
    const res = await request(`/v1/cases/${createdCaseId1}/review`, {
      method: "POST",
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      },
      body: {
        reviewOutcome: CaseReviewOutcome.CONFIRMED,
        reason: "Confirmed this old business listing belongs to me"
      }
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.state, ExposureLifecycleState.CONFIRMED);

    const auditReview = auditClient.recordedEvents.find(
      (e) => e.action === "CASE_REVIEWED" && e.entityId === createdCaseId1
    );
    assert.ok(auditReview, "Audit log CASE_REVIEWED must exist");
  });

  test("12. Idempotent Review: Submitting CONFIRMED again returns 200 with isIdempotent: true", async () => {
    const res = await request(`/v1/cases/${createdCaseId1}/review`, {
      method: "POST",
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      },
      body: {
        reviewOutcome: CaseReviewOutcome.CONFIRMED
      }
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.isIdempotent, true);
  });

  test("13. Dismissing a case as false positive transitions to DISMISSED_AS_FALSE_POSITIVE", async () => {
    // Create a new case for User A on source 2
    const checkId = crypto.randomUUID();
    const digest = crypto.createHash("sha256").update("snippet-source-2").digest("hex");

    const ingestRes = await request("/v1/cases/ingest", {
      method: "POST",
      headers: { "X-Internal-Service-Key": internalKey },
      body: {
        scanId: crypto.randomUUID(),
        sourceCheckId: checkId,
        userId: userA,
        identifierFingerprint: phoneFingerprintB,
        maskedIdentifier: "+91 99*****333",
        sourceId: sourceId2,
        sourceName: "India B2B Beta",
        sourceUrl: "https://beta.example.in/lead/333",
        matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
        evidenceSha256: digest
      }
    });
    const caseId = ingestRes.body.data.case.id;

    // Review to DISMISSED_AS_FALSE_POSITIVE
    const reviewRes = await request(`/v1/cases/${caseId}/review`, {
      method: "POST",
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      },
      body: {
        reviewOutcome: CaseReviewOutcome.DISMISSED_AS_FALSE_POSITIVE,
        reason: "This listing belongs to a different person with similar initials"
      }
    });

    assert.strictEqual(reviewRes.status, 200);
    assert.strictEqual(reviewRes.body.data.state, ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE);

    // Attempting to transition from DISMISSED_AS_FALSE_POSITIVE to CONFIRMED is rejected (409)
    const invalidRes = await request(`/v1/cases/${caseId}/review`, {
      method: "POST",
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      },
      body: {
        reviewOutcome: CaseReviewOutcome.CONFIRMED
      }
    });
    assert.strictEqual(invalidRes.status, 409);
    assert.strictEqual(invalidRes.body.error.code, "INVALID_STATE_TRANSITION");
  });

  // =========================================================================
  // 5. EVIDENCE RETRIEVAL & CRYPTOGRAPHIC INTEGRITY
  // =========================================================================

  test("14. Evidence Retrieval: Successfully downloads evidence with SHA-256 header", async () => {
    const detailRes = await request(`/v1/cases/${createdCaseId1}`, {
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      }
    });

    const evidenceMeta = detailRes.body.data.evidenceList[0];
    assert.ok(evidenceMeta, "Evidence metadata must exist");

    const evRes = await request(`/v1/cases/${createdCaseId1}/evidence/${evidenceMeta.id}`, {
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      }
    });

    assert.strictEqual(evRes.status, 200);
    assert.strictEqual(evRes.headers.get("x-evidence-sha256"), evidenceDigest1);
    assert.strictEqual(evRes.headers.get("cache-control"), "no-store, no-cache, must-revalidate, private");
    assert.strictEqual(JSON.stringify(evRes.body), evidenceContent1);
  });

  test("15. Evidence Integrity Check: Corrupted evidence object is detected and rejected (500)", async () => {
    const detailRes = await request(`/v1/cases/${createdCaseId1}`, {
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      }
    });

    const evidenceMeta = detailRes.body.data.evidenceList[0];

    // Corrupt the object in storage
    storageProvider.corruptObject(evidenceMeta.storageKey, '{"tampered": "hacked data"}');

    const evRes = await request(`/v1/cases/${createdCaseId1}/evidence/${evidenceMeta.id}`, {
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      }
    });

    assert.strictEqual(evRes.status, 500);
    assert.strictEqual(evRes.body.error.code, "EVIDENCE_INTEGRITY_COMPROMISED");

    // Restore original content for subsequent tests
    await storageProvider.store({
      storageKey: evidenceMeta.storageKey,
      data: evidenceContent1,
      expectedSha256: evidenceDigest1
    });
  });

  test("16. Cross-User Evidence Guard: User B cannot retrieve User A's evidence (403)", async () => {
    const detailRes = await request(`/v1/cases/${createdCaseId1}`, {
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      }
    });
    const evidenceMeta = detailRes.body.data.evidenceList[0];

    const evRes = await request(`/v1/cases/${createdCaseId1}/evidence/${evidenceMeta.id}`, {
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userB
      }
    });

    assert.strictEqual(evRes.status, 403);
  });

  test("17. Storage Unavailable: Returns 503 when storage provider is offline", async () => {
    storageProvider.setAvailable(false);

    const detailRes = await request(`/v1/cases/${createdCaseId1}`, {
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      }
    });
    const evidenceMeta = detailRes.body.data.evidenceList[0];

    const evRes = await request(`/v1/cases/${createdCaseId1}/evidence/${evidenceMeta.id}`, {
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      }
    });

    assert.strictEqual(evRes.status, 503);
    assert.strictEqual(evRes.body.error.code, "STORAGE_UNAVAILABLE");

    storageProvider.setAvailable(true);
  });

  // =========================================================================
  // 6. BACKWARD-COMPATIBLE LEGACY ROUTES
  // =========================================================================

  test("18. Legacy /confirm and /dismiss routes continue to function safely", async () => {
    // Create new case
    const checkId = crypto.randomUUID();
    const digest = crypto.createHash("sha256").update("legacy-test").digest("hex");
    const legacyFingerprint = crypto.createHash("sha256").update("+919711111111").digest("hex");

    const ingestRes = await request("/v1/cases/ingest", {
      method: "POST",
      headers: { "X-Internal-Service-Key": internalKey },
      body: {
        scanId: crypto.randomUUID(),
        sourceCheckId: checkId,
        userId: userA,
        identifierFingerprint: legacyFingerprint,
        maskedIdentifier: "+91 97*****111",
        sourceId: sourceId1,
        sourceName: "India Alpha",
        sourceUrl: "https://alpha.example.in/item/111",
        matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
        evidenceSha256: digest
      }
    });
    const legacyCaseId = ingestRes.body.data.case.id;

    // Test /confirm
    const confirmRes = await request(`/v1/cases/${legacyCaseId}/confirm`, {
      method: "POST",
      headers: {
        "X-Internal-Service-Key": internalKey,
        "X-User-Id": userA
      },
      body: { confirmationNotes: "Confirmed via legacy endpoint" }
    });
    assert.strictEqual(confirmRes.status, 200);
    assert.strictEqual(confirmRes.body.data.state, ExposureLifecycleState.CONFIRMED);
  });
});
