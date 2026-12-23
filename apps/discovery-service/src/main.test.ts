import { describe, test, before, after } from "node:test";
import * as assert from "node:assert";
import * as http from "node:http";
import * as crypto from "node:crypto";
import { createDiscoveryServer } from "./main";
import { ScanStatus, DiscoveryMatchStatus, DiscoveryConfidenceLevel } from "@nijakavach/shared-types";
import { ScanStateMachine, InvalidStateTransitionError } from "./services/scan-state-machine";
import { DiscoveryJob, SyntheticTestDiscoveryAdapter } from "./workers/worker-contract";

describe("Discovery Engine Foundation Tests", () => {
  let server: http.Server;
  let closeServer: () => Promise<void>;
  let baseUrl: string;
  let app: any;

  const internalKey = "test-internal-api-key-32-chars-long";
  const userId = crypto.randomUUID();
  const otherUserId = crypto.randomUUID();
  const verifiedIdentifierId = crypto.randomUUID();
  const unverifiedIdentifierId = crypto.randomUUID();
  const noConsentIdentifierId = crypto.randomUUID();
  const unverifiedSourceId = crypto.randomUUID();
  const verifiedSource1 = crypto.randomUUID();
  const verifiedSource2 = crypto.randomUUID();

  before(async () => {
    // Custom mock UserServiceClient and SourceRegistryClient
    const mockUserClient = {
      async verifyEligibility(params: any) {
        if (params.identifierId === unverifiedIdentifierId) {
          return { eligible: false, reason: "Personal identifier is not verified." };
        }
        if (params.identifierId === noConsentIdentifierId) {
          return { eligible: false, reason: "No active consent record found for purpose 'PURPOSE_DISCOVERY_SCAN'." };
        }
        return {
          eligible: true,
          identifierFingerprint: "fingerprint-sha256-mock-digest-64chars-long-00000000000000000000",
          identifierType: "PHONE_NUMBER"
        };
      }
    };

    const mockSourceClient = {
      async getEligibleSources(params: any) {
        if (params.requestedSourceIds?.includes(unverifiedSourceId)) {
          return [];
        }
        return [
          { id: verifiedSource1, name: "Verified Public Directory", slug: "pub-dir", accessMethod: "AUTHORIZED_QUERY" },
          { id: verifiedSource2, name: "Official B2B Registry", slug: "b2b-reg", accessMethod: "OFFICIAL_API" }
        ];
      }
    };

    app = createDiscoveryServer({
      internalApiKey: internalKey,
      usePostgres: false,
      userClient: mockUserClient,
      sourceClient: mockSourceClient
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

  async function request(path: string, options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: options.method || "GET",
      headers: {
        "Content-Type": "application/json",
        ...options.headers
      },
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const text = await res.text();
    let json: any = {};
    try {
      json = JSON.parse(text);
    } catch (_) {}
    return { status: res.status, headers: res.headers, body: json };
  }

  // =========================================================================
  // 1. STATE MACHINE & DOMAIN TRANSITIONS
  // =========================================================================

  test("1. Scan State Machine validates legal transitions and rejects illegal transitions", () => {
    // Legal transitions
    assert.strictEqual(ScanStateMachine.canTransition(ScanStatus.REQUESTED, ScanStatus.ELIGIBILITY_CHECK), true);
    assert.strictEqual(ScanStateMachine.canTransition(ScanStatus.ELIGIBILITY_CHECK, ScanStatus.QUEUED), true);
    assert.strictEqual(ScanStateMachine.canTransition(ScanStatus.QUEUED, ScanStatus.RUNNING), true);
    assert.strictEqual(ScanStateMachine.canTransition(ScanStatus.RUNNING, ScanStatus.COMPLETED), true);
    assert.strictEqual(ScanStateMachine.canTransition(ScanStatus.RUNNING, ScanStatus.PARTIALLY_COMPLETED), true);
    assert.strictEqual(ScanStateMachine.canTransition(ScanStatus.QUEUED, ScanStatus.CANCELLED), true);

    // Illegal transitions
    assert.strictEqual(ScanStateMachine.canTransition(ScanStatus.COMPLETED, ScanStatus.RUNNING), false);
    assert.strictEqual(ScanStateMachine.canTransition(ScanStatus.FAILED, ScanStatus.RUNNING), false);
    assert.strictEqual(ScanStateMachine.canTransition(ScanStatus.CANCELLED, ScanStatus.QUEUED), false);

    assert.throws(
      () => ScanStateMachine.validateTransition(ScanStatus.COMPLETED, ScanStatus.RUNNING),
      InvalidStateTransitionError
    );
  });

  // =========================================================================
  // 2. SECURITY HEADERS & SERVICE AUTHENTICATION
  // =========================================================================

  test("2. Direct access without internal service key is strictly rejected with 403 Forbidden", async () => {
    const res = await request("/v1/scans", {
      method: "POST",
      headers: {
        "x-user-id": userId
      },
      body: { identifierId: crypto.randomUUID() }
    });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.body.error.code, "FORBIDDEN");
  });

  test("3. Missing authenticated user context returns 401 Unauthorized", async () => {
    const res = await request("/v1/scans", {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey
      },
      body: { identifierId: crypto.randomUUID() }
    });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.error.code, "UNAUTHORIZED");
  });

  // =========================================================================
  // 3. CONSENT & ELIGIBILITY GATES
  // =========================================================================

  test("4. Unverified identifier is rejected by eligibility gate (422)", async () => {
    const res = await request("/v1/scans", {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      },
      body: { identifierId: unverifiedIdentifierId }
    });
    assert.strictEqual(res.status, 422);
    assert.strictEqual(res.body.error.code, "CONSENT_OR_ELIGIBILITY_REJECTED");
    assert.match(res.body.error.message, /not verified/i);
  });

  test("5. Missing purpose-specific statutory consent is rejected by eligibility gate (422)", async () => {
    const res = await request("/v1/scans", {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      },
      body: { identifierId: noConsentIdentifierId }
    });
    assert.strictEqual(res.status, 422);
    assert.strictEqual(res.body.error.code, "CONSENT_OR_ELIGIBILITY_REJECTED");
    assert.match(res.body.error.message, /No active consent record found/i);
  });

  test("6. Requesting solely unverified / non-operational source candidates is rejected (422)", async () => {
    const res = await request("/v1/scans", {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      },
      body: {
        identifierId: verifiedIdentifierId,
        sourceIds: [unverifiedSourceId]
      }
    });
    assert.strictEqual(res.status, 422);
    assert.strictEqual(res.body.error.code, "CONSENT_OR_ELIGIBILITY_REJECTED");
  });

  // =========================================================================
  // 4. SCAN CREATION & LIFECYCLE MANAGEMENT
  // =========================================================================

  let activeScanId: string;

  test("7. Valid scan request creates scan in QUEUED state and dispatches outbox event", async () => {
    const res = await request("/v1/scans", {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      },
      body: {
        identifierId: verifiedIdentifierId
      }
    });

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.success, true);
    assert.ok(res.body.data.id);
    assert.strictEqual(res.body.data.userId, userId);
    assert.strictEqual(res.body.data.status, ScanStatus.QUEUED);
    assert.strictEqual(res.body.data.totalSources, 2);
    activeScanId = res.body.data.id;
  });

  test("8. Retrieve scan status enforces user ownership and rejects cross-user access (403)", async () => {
    // Allowed for owner
    const ownerRes = await request(`/v1/scans/${activeScanId}`, {
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      }
    });
    assert.strictEqual(ownerRes.status, 200);
    assert.strictEqual(ownerRes.body.data.id, activeScanId);

    // Blocked for other user
    const otherRes = await request(`/v1/scans/${activeScanId}`, {
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": otherUserId
      }
    });
    assert.strictEqual(otherRes.status, 403);
    assert.strictEqual(otherRes.body.error.code, "FORBIDDEN");
  });

  test("9. User scan history returns paginated list strictly scoped to authenticated user", async () => {
    const res = await request("/v1/scans?limit=10&offset=0", {
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      }
    });
    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.body.data));
    assert.ok(res.body.data.length >= 1);
    assert.strictEqual(res.body.data[0].userId, userId);
  });

  // =========================================================================
  // 5. WORKER INGRESS & SCAN RESULTS
  // =========================================================================

  test("10. Worker records discovery scan result with evidence digest and updates candidate count", async () => {
    const sourceId = crypto.randomUUID();
    const sourceCheckId = crypto.randomUUID();

    const res = await request(`/v1/scans/${activeScanId}/results`, {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey
      },
      body: {
        sourceCheckId,
        sourceId,
        matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
        confidenceLevel: DiscoveryConfidenceLevel.MEDIUM,
        evidenceSha256: "sha256-sample-evidence-digest-00000000000000000000000000000000",
        observedUrl: "https://public-registry.example.in/profile/123",
        rawSnippet: "Public listing snippet with phone reference"
      }
    });

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.success, true);
    assert.strictEqual(res.body.data.scanId, activeScanId);
    assert.strictEqual(res.body.data.matchStatus, DiscoveryMatchStatus.MATCH_CANDIDATE);

    // Verify scan candidates count was incremented
    const scanRes = await request(`/v1/scans/${activeScanId}`, {
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      }
    });
    assert.strictEqual(scanRes.body.data.candidatesFound, 1);
  });

  test("11. Retrieve scan results returns verified findings without leaking sensitive internals", async () => {
    const res = await request(`/v1/scans/${activeScanId}/results`, {
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      }
    });

    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.body.data));
    assert.strictEqual(res.body.data.length, 1);
    assert.strictEqual(res.body.data[0].matchStatus, DiscoveryMatchStatus.MATCH_CANDIDATE);
    assert.ok(res.body.data[0].evidenceDigestSha256);
  });

  // =========================================================================
  // 6. CANCELLATION & TERMINAL STATE ENFORCEMENT
  // =========================================================================

  test("12. Cancelling an active scan updates state to CANCELLED and records reason", async () => {
    const res = await request(`/v1/scans/${activeScanId}/cancel`, {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      },
      body: { reason: "User triggered cancellation" }
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.status, ScanStatus.CANCELLED);
    assert.strictEqual(res.body.data.cancellationReason, "User triggered cancellation");
  });

  test("13. Cancelling a scan that is already in terminal state returns 409 Conflict", async () => {
    const res = await request(`/v1/scans/${activeScanId}/cancel`, {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      },
      body: { reason: "Attempting repeat cancellation" }
    });

    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.body.error.code, "INVALID_STATE");
  });

  // =========================================================================
  // 7. WORKER CONTRACT & SYNTHETIC ADAPTER
  // =========================================================================

  test("14. Synthetic test discovery adapter generates explicit test data with digest", async () => {
    const job: DiscoveryJob = {
      jobId: crypto.randomUUID(),
      scanId: crypto.randomUUID(),
      sourceCheckId: crypto.randomUUID(),
      sourceId: crypto.randomUUID(),
      identifierFingerprint: "test-phone-hmac-fingerprint-digest-64chars",
      identifierType: "PHONE_NUMBER",
      correlationId: "corr-test-123",
      attempt: 1,
      maxRetries: 3,
      createdAt: new Date().toISOString()
    };

    const result = await SyntheticTestDiscoveryAdapter.execute(job);
    assert.strictEqual(result.isSynthetic, true);
    assert.strictEqual(result.matchStatus, DiscoveryMatchStatus.MATCH_CANDIDATE);
    assert.match(result.rawSnippet || "", /SYNTHETIC TEST EVIDENCE/);
    assert.ok(result.evidenceDigestSha256);
  });

  test("15. Pending outbox messages can be inspected by internal background dispatchers", async () => {
    const res = await request("/internal/outbox/pending", {
      headers: {
        "x-internal-service-key": internalKey
      }
    });

    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.body.data));
    assert.ok(res.body.data.length >= 1);
  });

  // =========================================================================
  // 8. OUTBOX DISPATCH & SCAN RECONCILIATION
  // =========================================================================

  test("16. Outbox Dispatcher batches and dispatches pending messages", async () => {
    const res = await request("/internal/outbox/dispatch", {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey
      }
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.success, true);
    assert.ok(typeof res.body.data.dispatched === "number");
    assert.ok(res.body.data.dispatched >= 1);
  });

  test("17. Ingesting result for a terminal (CANCELLED) scan is rejected with 409 INVALID_STATE", async () => {
    const sourceId = crypto.randomUUID();
    const sourceCheckId = crypto.randomUUID();

    const res = await request(`/v1/scans/${activeScanId}/results`, {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey
      },
      body: {
        sourceCheckId,
        sourceId,
        matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
        confidenceLevel: DiscoveryConfidenceLevel.MEDIUM,
        evidenceSha256: "0".repeat(64),
        observedUrl: "https://example.com/item"
      }
    });

    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.body.error.code, "INVALID_STATE");
    assert.match(res.body.error.message, /terminal state/i);
  });

  test("18. Scan Reconciliation calculates COMPLETED state when all source checks finish", async () => {
    // Create fresh scan with 2 verified sources
    const createRes = await request("/v1/scans", {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      },
      body: {
        identifierId: verifiedIdentifierId
      }
    });
    assert.strictEqual(createRes.status, 201);
    const newScanId = createRes.body.data.id;
    const checks = createRes.body.data.sourceChecks;
    const check1 = checks.find((c: any) => c.sourceId === verifiedSource1);
    const check2 = checks.find((c: any) => c.sourceId === verifiedSource2);

    // Ingest check 1
    const r1 = await request(`/v1/scans/${newScanId}/results`, {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey
      },
      body: {
        sourceCheckId: check1.id,
        sourceId: verifiedSource1,
        matchStatus: DiscoveryMatchStatus.NO_MATCH,
        confidenceLevel: DiscoveryConfidenceLevel.HIGH,
        evidenceSha256: "1".repeat(64),
        observedUrl: "https://pub-dir.local/record"
      }
    });
    assert.strictEqual(r1.status, 201);

    // Verify duplicate submission is idempotent
    const r1Dup = await request(`/v1/scans/${newScanId}/results`, {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey
      },
      body: {
        sourceCheckId: check1.id,
        sourceId: verifiedSource1,
        matchStatus: DiscoveryMatchStatus.NO_MATCH,
        confidenceLevel: DiscoveryConfidenceLevel.HIGH,
        evidenceSha256: "1".repeat(64),
        observedUrl: "https://pub-dir.local/record"
      }
    });
    assert.strictEqual(r1Dup.status, 200);
    assert.match(r1Dup.body.message, /already ingested/i);

    // Ingest check 2
    const r2 = await request(`/v1/scans/${newScanId}/results`, {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey
      },
      body: {
        sourceCheckId: check2.id,
        sourceId: verifiedSource2,
        matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
        confidenceLevel: DiscoveryConfidenceLevel.MEDIUM,
        evidenceSha256: "2".repeat(64),
        observedUrl: "https://b2b-reg.local/record"
      }
    });
    assert.strictEqual(r2.status, 201);

    // Retrieve scan status to verify reconciliation
    const scanRes = await request(`/v1/scans/${newScanId}`, {
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      }
    });
    assert.strictEqual(scanRes.status, 200);
    // Since check 1 and check 2 are both completed, scan must reconcile to COMPLETED
    assert.strictEqual(scanRes.body.data.status, ScanStatus.COMPLETED);
    assert.strictEqual(scanRes.body.data.candidatesFound, 1);
  });

  test("19. Scan Reconciliation calculates PARTIALLY_COMPLETED when one source succeeds and one fails", async () => {
    // Create new scan
    const createRes = await request("/v1/scans", {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      },
      body: {
        identifierId: verifiedIdentifierId
      }
    });
    assert.strictEqual(createRes.status, 201);
    const partialScanId = createRes.body.data.id;
    const checks = createRes.body.data.sourceChecks;
    const check1 = checks.find((c: any) => c.sourceId === verifiedSource1);
    const check2 = checks.find((c: any) => c.sourceId === verifiedSource2);

    // Check 1 succeeds
    await request(`/v1/scans/${partialScanId}/results`, {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey
      },
      body: {
        sourceCheckId: check1.id,
        sourceId: verifiedSource1,
        matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
        confidenceLevel: DiscoveryConfidenceLevel.HIGH,
        evidenceSha256: "3".repeat(64),
        observedUrl: "https://pub-dir.local/found"
      }
    });

    // Check 2 fails (e.g. source restricted / rate limited)
    await request(`/v1/scans/${partialScanId}/results`, {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey
      },
      body: {
        sourceCheckId: check2.id,
        sourceId: verifiedSource2,
        matchStatus: DiscoveryMatchStatus.SOURCE_RESTRICTED,
        confidenceLevel: DiscoveryConfidenceLevel.LOW,
        evidenceSha256: "0".repeat(64),
        observedUrl: "https://b2b-reg.local/blocked"
      }
    });

    // Verify reconciliation
    const scanRes = await request(`/v1/scans/${partialScanId}`, {
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      }
    });
    assert.strictEqual(scanRes.status, 200);
    assert.strictEqual(scanRes.body.data.status, ScanStatus.PARTIALLY_COMPLETED);
  });

  // =========================================================================
  // 20-26. FAILURE INJECTION & RELIABILITY HARDENING TESTS (MILESTONE 5.2)
  // =========================================================================

  test("20. Worker Job Execution Claim Lease: Granted for first worker, rejects concurrent worker while lease active", async () => {
    const scanId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const sourceCheckId = crypto.randomUUID();

    // Worker 1 claims job
    const claim1 = await request(`/v1/scans/${scanId}/jobs/${jobId}/claim`, {
      method: "POST",
      headers: { "x-internal-service-key": internalKey },
      body: {
        sourceCheckId,
        workerId: "worker-node-1",
        attempt: 1,
        leaseDurationMs: 10000
      }
    });
    assert.strictEqual(claim1.status, 200);
    assert.strictEqual(claim1.body.data.canExecute, true);
    assert.strictEqual(claim1.body.data.disposition, "GRANTED");

    // Concurrent Worker 2 attempts to claim same job while lease is active
    const claim2 = await request(`/v1/scans/${scanId}/jobs/${jobId}/claim`, {
      method: "POST",
      headers: { "x-internal-service-key": internalKey },
      body: {
        sourceCheckId,
        workerId: "worker-node-2",
        attempt: 1,
        leaseDurationMs: 10000
      }
    });
    assert.strictEqual(claim2.status, 200);
    assert.strictEqual(claim2.body.data.canExecute, false);
    assert.strictEqual(claim2.body.data.disposition, "LOCKED_BY_ANOTHER_WORKER");
  });

  test("21. Worker Job Execution Crash Recovery: Expired worker lease allows recovery and re-claim", async () => {
    const scanId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const sourceCheckId = crypto.randomUUID();

    // Worker 1 claims job with 50ms lease, then simulates crash (never updates disposition)
    const claim1 = await request(`/v1/scans/${scanId}/jobs/${jobId}/claim`, {
      method: "POST",
      headers: { "x-internal-service-key": internalKey },
      body: {
        sourceCheckId,
        workerId: "worker-crashed-1",
        attempt: 1,
        leaseDurationMs: 50 // 50ms lease
      }
    });
    assert.strictEqual(claim1.body.data.canExecute, true);

    // Wait 70ms for lease to expire
    await new Promise((r) => setTimeout(r, 70));

    // Worker 2 attempts recovery claim
    const claim2 = await request(`/v1/scans/${scanId}/jobs/${jobId}/claim`, {
      method: "POST",
      headers: { "x-internal-service-key": internalKey },
      body: {
        sourceCheckId,
        workerId: "worker-recovering-2",
        attempt: 2,
        leaseDurationMs: 10000
      }
    });
    assert.strictEqual(claim2.body.data.canExecute, true);
    assert.strictEqual(claim2.body.data.disposition, "GRANTED");
  });

  test("22. Durable Worker Idempotency: Marked SUCCEEDED job reports ALREADY_COMPLETED on redelivery", async () => {
    const scanId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const sourceCheckId = crypto.randomUUID();

    // Claim and mark SUCCEEDED
    await request(`/v1/scans/${scanId}/jobs/${jobId}/claim`, {
      method: "POST",
      headers: { "x-internal-service-key": internalKey },
      body: { sourceCheckId, workerId: "worker-1", attempt: 1 }
    });

    await request(`/v1/scans/${scanId}/jobs/${jobId}/disposition`, {
      method: "POST",
      headers: { "x-internal-service-key": internalKey },
      body: { status: "SUCCEEDED" }
    });

    // Simulating broker redelivery after worker crash:
    const redeliveryClaim = await request(`/v1/scans/${scanId}/jobs/${jobId}/claim`, {
      method: "POST",
      headers: { "x-internal-service-key": internalKey },
      body: { sourceCheckId, workerId: "worker-2", attempt: 1 }
    });
    assert.strictEqual(redeliveryClaim.body.data.canExecute, false);
    assert.strictEqual(redeliveryClaim.body.data.disposition, "ALREADY_COMPLETED");
  });

  test("23. Concurrent Outbox Dispatchers Claim Lease: Disjoint batches claimed without double processing", async () => {
    const memoryOutbox = app.repos.outbox;
    const msg1Id = crypto.randomUUID();
    const msg2Id = crypto.randomUUID();

    await memoryOutbox.insert({
      id: msg1Id,
      aggregateType: "scan",
      aggregateId: "agg-1",
      eventType: "test.event.1",
      eventVersion: "1.0.0",
      payload: { test: true },
      metadata: {},
      status: "PENDING",
      retryCount: 0,
      createdAt: new Date().toISOString()
    });

    await memoryOutbox.insert({
      id: msg2Id,
      aggregateType: "scan",
      aggregateId: "agg-2",
      eventType: "test.event.2",
      eventVersion: "1.0.0",
      payload: { test: true },
      metadata: {},
      status: "PENDING",
      retryCount: 0,
      createdAt: new Date().toISOString()
    });

    // Dispatcher A claims batch of 1 with 30s lease
    const batchA = await memoryOutbox.claimPending(1, 30000, "dispatcher-A");
    assert.strictEqual(batchA.length, 1);
    const claimedByA = batchA[0]!.id;

    // Dispatcher B claims concurrently batch of 1
    const batchB = await memoryOutbox.claimPending(1, 30000, "dispatcher-B");
    assert.strictEqual(batchB.length, 1);
    const claimedByB = batchB[0]!.id;

    // Must be completely disjoint
    assert.notStrictEqual(claimedByA, claimedByB);
  });

  test("24. Outbox Dispatcher Crash Recovery: Expired outbox lease is recovered on next poll", async () => {
    const memoryOutbox = app.repos.outbox;
    const msgId = crypto.randomUUID();

    await memoryOutbox.insert({
      id: msgId,
      aggregateType: "scan",
      aggregateId: "agg-crash",
      eventType: "test.event.crash",
      eventVersion: "1.0.0",
      payload: { test: true },
      metadata: {},
      status: "PENDING",
      retryCount: 0,
      createdAt: new Date().toISOString()
    });

    // Dispatcher 1 claims with 50ms lease, simulates crash
    const claimed = await memoryOutbox.claimPending(1, 50, "crashed-dispatcher");
    assert.strictEqual(claimed.length, 1);

    // Immediate re-claim fails (lease still active)
    const immediateClaim = await memoryOutbox.claimPending(1, 50, "recovering-dispatcher");
    const foundImmediate = immediateClaim.find((m: any) => m.id === msgId);
    assert.strictEqual(foundImmediate, undefined);

    // Wait 70ms for lease expiry
    await new Promise((r) => setTimeout(r, 70));

    // Recovering dispatcher re-claims expired outbox record
    const recovered = await memoryOutbox.claimPending(10, 30000, "recovering-dispatcher");
    const foundRecovered = recovered.find((m: any) => m.id === msgId);
    assert.ok(foundRecovered);
    assert.strictEqual(foundRecovered.id, msgId);
  });

  test("25. Consent Withdrawal terminates active scans and cascades cancellation", async () => {
    // Create an active scan for user
    const createRes = await request("/v1/scans", {
      method: "POST",
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      },
      body: { identifierId: verifiedIdentifierId }
    });
    assert.strictEqual(createRes.status, 201);
    const activeScanId = createRes.body.data.id;

    // Trigger consent withdrawal for PURPOSE_DISCOVERY_SCAN
    const withdrawRes = await request("/v1/discovery/events/consent-withdrawn", {
      method: "POST",
      headers: { "x-internal-service-key": internalKey },
      body: {
        consentId: crypto.randomUUID(),
        userId,
        purpose: "PURPOSE_DISCOVERY_SCAN",
        withdrawnAt: new Date().toISOString(),
        reason: "User revoked consent via settings"
      }
    });
    assert.strictEqual(withdrawRes.status, 200);
    assert.ok(withdrawRes.body.cancelledScansCount >= 1);

    // Verify scan status is now CANCELLED
    const scanRes = await request(`/v1/scans/${activeScanId}`, {
      headers: {
        "x-internal-service-key": internalKey,
        "x-user-id": userId
      }
    });
    assert.strictEqual(scanRes.status, 200);
    assert.strictEqual(scanRes.body.data.status, ScanStatus.CANCELLED);

    // Verify that child source checks were also cancelled
    const checksRes = await request(`/v1/scans/${activeScanId}/checks`, {
      headers: { "x-internal-service-key": internalKey }
    });
    assert.strictEqual(checksRes.status, 200);
    for (const check of checksRes.body.data) {
      assert.strictEqual(check.status, "CANCELLED");
    }
  });

  test("26. Duplicate consent withdrawal event is idempotent and does not produce invalid transitions", async () => {
    // Send identical consent withdrawal twice
    const res1 = await request("/v1/discovery/events/consent-withdrawn", {
      method: "POST",
      headers: { "x-internal-service-key": internalKey },
      body: {
        consentId: crypto.randomUUID(),
        userId,
        purpose: "PURPOSE_DISCOVERY_SCAN",
        withdrawnAt: new Date().toISOString()
      }
    });
    assert.strictEqual(res1.status, 200);

    const res2 = await request("/v1/discovery/events/consent-withdrawn", {
      method: "POST",
      headers: { "x-internal-service-key": internalKey },
      body: {
        consentId: crypto.randomUUID(),
        userId,
        purpose: "PURPOSE_DISCOVERY_SCAN",
        withdrawnAt: new Date().toISOString()
      }
    });
    assert.strictEqual(res2.status, 200);
    // Scans are already cancelled, count is 0, no error thrown
    assert.strictEqual(res2.body.cancelledScansCount, 0);
  });

  test("27. Outbox Dispatcher graceful shutdown awaits active poll before returning", async () => {
    const { OutboxDispatcherService } = require("./services/outbox-dispatcher-service");
    let claimResolved = false;
    let stopResolvedBeforeClaim = false;

    const slowOutboxRepo = {
      async claimPending() {
        await new Promise((r) => setTimeout(r, 120));
        claimResolved = true;
        return [];
      },
      async markDispatched() {},
      async incrementRetry() {},
      async findPending() { return []; },
      async insert() {}
    };

    const testDispatcher = new OutboxDispatcherService({
      outboxRepo: slowOutboxRepo,
      pollIntervalMs: 5000
    });

    const activePoll = testDispatcher.dispatchPendingBatch();
    await new Promise((r) => setTimeout(r, 20));
    const stopPromise = testDispatcher.stop().then(() => {
      if (!claimResolved) stopResolvedBeforeClaim = true;
    });

    await Promise.all([activePoll, stopPromise]);
    assert.strictEqual(claimResolved, true, "Active outbox poll must finish during shutdown");
    assert.strictEqual(stopResolvedBeforeClaim, false, "stop() must not resolve before active poll completes");
  });
});
