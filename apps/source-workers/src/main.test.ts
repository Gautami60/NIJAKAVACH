import { test, describe } from "node:test";
import * as assert from "node:assert";
import * as crypto from "node:crypto";
import { InMemoryEventBus } from "@nijakavach/event-contracts";
import { DiscoveryJob } from "@nijakavach/contracts";
import { ScanStatus, DiscoveryMatchStatus, DiscoveryConfidenceLevel } from "@nijakavach/shared-types";
import {
  SourceWorkerPool,
  createSourceWorkerServer,
  WorkerJob,
  CircuitBreaker,
  DiscoveryJobConsumer,
  DiscoveryApiClient
} from "./main";

describe("Source Workers Foundation Tests", () => {
  test("1. Worker pool processes a valid job to completion", async () => {
    const pool = new SourceWorkerPool({ maxConcurrency: 3, jobTimeoutMs: 1000 });

    const job: WorkerJob<{ targetPhone: string }> = {
      jobId: "job-001",
      queue: "discovery.scan.dispatched",
      payload: { targetPhone: "+919876543210" },
      attempt: 1,
      createdAt: new Date().toISOString(),
      correlationId: "corr-test-1"
    };

    let executed = false;
    const res = await pool.processJob(job, async (payload, corrId) => {
      executed = true;
      assert.strictEqual(corrId, "corr-test-1");
      return { matchesFound: 2, identifier: payload.targetPhone };
    });

    assert.strictEqual(executed, true);
    assert.strictEqual(res.success, true);
    assert.deepStrictEqual(res.result, { matchesFound: 2, identifier: "+919876543210" });
    assert.strictEqual(pool.getActiveJobCount(), 0);
  });

  test("2. Idempotency deduplication suppresses duplicate job executions", async () => {
    const pool = new SourceWorkerPool({ maxConcurrency: 3 });

    const job: WorkerJob<{ action: string }> = {
      jobId: "duplicate-job-999",
      queue: "removal.dispatch",
      payload: { action: "SEND_OPT_OUT" },
      attempt: 1,
      createdAt: new Date().toISOString(),
      correlationId: "corr-idem-1"
    };

    let executionCount = 0;
    const executor = async () => {
      executionCount++;
      return "SUCCESS";
    };

    // First execution
    const r1 = await pool.processJob(job, executor);
    assert.strictEqual(r1.success, true);
    assert.strictEqual(executionCount, 1);

    // Second execution with identical jobId
    const r2 = await pool.processJob(job, executor);
    assert.strictEqual(r2.success, true);
    assert.strictEqual(executionCount, 1, "Idempotent job must not re-run executor");
  });

  test("3. Job timeout guard terminates hanging jobs", async () => {
    const pool = new SourceWorkerPool({
      maxConcurrency: 2,
      jobTimeoutMs: 100 // 100ms timeout
    });

    const job: WorkerJob<{ action: string }> = {
      jobId: "hanging-job-001",
      queue: "discovery.scan.dispatched",
      payload: { action: "SLOW_CRAWL" },
      attempt: 1,
      createdAt: new Date().toISOString(),
      correlationId: "corr-timeout-1"
    };

    const res = await pool.processJob(job, async () => {
      await new Promise((r) => setTimeout(r, 500));
      return "DONE";
    });

    assert.strictEqual(res.success, false);
    assert.match(res.error || "", /timed out after 100ms/);
    assert.strictEqual(pool.getActiveJobCount(), 0);
  });

  test("4. Failed job under maxRetries schedules retry and avoids dead-lettering", async () => {
    const eventBus = new InMemoryEventBus();
    const pool = new SourceWorkerPool({
      maxConcurrency: 2,
      maxRetries: 3,
      eventBus
    });

    const job: WorkerJob<{ action: string }> = {
      jobId: "retryable-job-001",
      queue: "discovery.scan.dispatched",
      payload: { action: "FAIL_ONCE" },
      attempt: 1,
      createdAt: new Date().toISOString(),
      correlationId: "corr-retry-1"
    };

    const res = await pool.processJob(job, async () => {
      throw new Error("Temporary network glitch");
    });

    assert.strictEqual(res.success, false);
    assert.strictEqual(res.error, "Temporary network glitch");
    assert.strictEqual(res.deadLettered, false, "Should not dead-letter when attempt < maxRetries");
    assert.strictEqual(eventBus.getDeadLetterCount("discovery.scan.dispatched"), 0);
  });

  test("5. Exhausted retries routes job to dead-letter queue (*.dlx)", async () => {
    const eventBus = new InMemoryEventBus();
    const pool = new SourceWorkerPool({
      maxConcurrency: 2,
      maxRetries: 3,
      eventBus
    });

    const job: WorkerJob<{ action: string }> = {
      jobId: "exhausted-job-001",
      queue: "removal.dispatch",
      payload: { action: "PERMANENT_FAIL" },
      attempt: 3,
      createdAt: new Date().toISOString(),
      correlationId: "corr-dlq-1"
    };

    const res = await pool.processJob(job, async () => {
      throw new Error("HTTP 400 Source rejected removal payload");
    });

    assert.strictEqual(res.success, false);
    assert.strictEqual(res.deadLettered, true, "Should dead-letter when attempt >= maxRetries");

    assert.strictEqual(eventBus.getDeadLetterCount("removal.dispatch"), 1);
    const dlqItems = eventBus.getDeadLetterItems("removal.dispatch");
    assert.strictEqual(dlqItems.length, 1);
    assert.strictEqual(dlqItems[0]?.reason, "HTTP 400 Source rejected removal payload");
  });

  test("6. Worker pool rejects jobs during shutdown and drains active work", async () => {
    const pool = new SourceWorkerPool({ maxConcurrency: 2 });
    const shutdownPromise = pool.shutdown(500);

    const job: WorkerJob<{ action: string }> = {
      jobId: "rejected-job-001",
      queue: "discovery.scan.dispatched",
      payload: { action: "NEW_JOB" },
      attempt: 1,
      createdAt: new Date().toISOString(),
      correlationId: "corr-shut-1"
    };

    const res = await pool.processJob(job, async () => "OK");
    assert.strictEqual(res.success, false);
    assert.match(res.error || "", /shutting down/i);

    await shutdownPromise;
    assert.strictEqual(pool.isAcceptingJobs(), false);
  });

  test("7. Health probes verify worker liveness and component readiness", async () => {
    const { healthChecker, pool } = createSourceWorkerServer();

    const liveness = healthChecker.executeLiveness();
    assert.strictEqual(liveness.status, "UP");
    assert.strictEqual(liveness.service, "source-workers");

    const readiness = await healthChecker.executeReadiness();
    assert.strictEqual(readiness.status, "UP");
    assert.strictEqual(readiness.components["rabbitmq_worker_channel"]?.status, "UP");
    assert.strictEqual(readiness.components["s3_storage_client"]?.status, "UP");
    assert.strictEqual(pool.isAcceptingJobs(), true);
  });

  // =========================================================================
  // 8. DISCOVERY JOB CONSUMER & ADAPTER ORCHESTRATION TESTS
  // =========================================================================

  test("8. DiscoveryJobConsumer executes registered adapter and posts result to Discovery Service", async () => {
    const scanId = crypto.randomUUID();
    const sourceId = crypto.randomUUID();
    const sourceCheckId = crypto.randomUUID();
    const jobId = crypto.randomUUID();

    const postedResults: any[] = [];
    const mockApiClient: DiscoveryApiClient = {
      async getScan(sId) {
        return { id: sId, status: ScanStatus.RUNNING, userId: "user-123" };
      },
      async postResult(sId, payload) {
        postedResults.push({ sId, payload });
        return { success: true, data: { id: "res-001" } };
      }
    };

    const consumer = new DiscoveryJobConsumer({
      internalApiKey: "test-key-32-chars-long-secret",
      discoveryBaseUrl: "http://localhost:4004",
      isProduction: false,
      apiClient: mockApiClient
    });

    const job: DiscoveryJob = {
      jobId,
      scanId,
      sourceCheckId,
      sourceId,
      identifierFingerprint: "fingerprint-sha256-mock-digest-64chars-long-00000000000000000000",
      identifierType: "PHONE_NUMBER",
      correlationId: "corr-consumer-test-1",
      attempt: 1,
      maxRetries: 3,
      createdAt: new Date().toISOString()
    };

    let acked = false;
    let nacked = false;
    const res = await consumer.processJob(
      job,
      () => { acked = true; },
      () => { nacked = true; }
    );

    assert.strictEqual(res.processed, true);
    assert.strictEqual(res.outcome, "COMPLETED");
    assert.strictEqual(acked, true);
    assert.strictEqual(nacked, false);
    assert.strictEqual(postedResults.length, 1);
    assert.strictEqual(postedResults[0].payload.sourceCheckId, sourceCheckId);
    assert.strictEqual(postedResults[0].payload.matchStatus, DiscoveryMatchStatus.MATCH_CANDIDATE);
  });

  test("9. DiscoveryJobConsumer suppresses duplicate deliveries using idempotency tracker", async () => {
    const jobId = crypto.randomUUID();
    const mockApiClient: DiscoveryApiClient = {
      async getScan(sId) {
        return { id: sId, status: ScanStatus.RUNNING, userId: "user-123" };
      },
      async postResult() {
        return { success: true };
      }
    };

    const consumer = new DiscoveryJobConsumer({
      internalApiKey: "test-key-32-chars-long-secret",
      discoveryBaseUrl: "http://localhost:4004",
      isProduction: false,
      apiClient: mockApiClient
    });

    const job: DiscoveryJob = {
      jobId,
      scanId: crypto.randomUUID(),
      sourceCheckId: crypto.randomUUID(),
      sourceId: crypto.randomUUID(),
      identifierFingerprint: "fingerprint-sha256-mock-digest-64chars-long-00000000000000000000",
      identifierType: "PHONE_NUMBER",
      correlationId: "corr-idem-test",
      attempt: 1,
      maxRetries: 3,
      createdAt: new Date().toISOString()
    };

    let ackCount = 0;
    // First run
    await consumer.processJob(job, () => { ackCount++; }, () => {});
    assert.strictEqual(ackCount, 1);

    // Second run with duplicate jobId
    const res2 = await consumer.processJob(job, () => { ackCount++; }, () => {});
    assert.strictEqual(res2.outcome, "IDEMPOTENT_DUPLICATE");
    assert.strictEqual(ackCount, 2); // Message acked without duplicate execution
  });

  test("10. DiscoveryJobConsumer aborts job execution when scan has been cancelled", async () => {
    const scanId = crypto.randomUUID();
    let adapterExecuted = false;

    const mockApiClient: DiscoveryApiClient = {
      async getScan(sId) {
        return { id: sId, status: ScanStatus.CANCELLED, userId: "user-123" };
      },
      async postResult() {
        return { success: true };
      }
    };

    const consumer = new DiscoveryJobConsumer({
      internalApiKey: "test-key-32-chars-long-secret",
      discoveryBaseUrl: "http://localhost:4004",
      isProduction: false,
      apiClient: mockApiClient
    });

    consumer.setDefaultAdapter(async () => {
      adapterExecuted = true;
      throw new Error("Adapter should not execute for cancelled scan!");
    });

    const job: DiscoveryJob = {
      jobId: crypto.randomUUID(),
      scanId,
      sourceCheckId: crypto.randomUUID(),
      sourceId: crypto.randomUUID(),
      identifierFingerprint: "fingerprint-sha256-mock-digest-64chars-long-00000000000000000000",
      identifierType: "PHONE_NUMBER",
      correlationId: "corr-cancelled-test",
      attempt: 1,
      maxRetries: 3,
      createdAt: new Date().toISOString()
    };

    let acked = false;
    const res = await consumer.processJob(job, () => { acked = true; }, () => {});

    assert.strictEqual(res.outcome, "ABORTED_SCAN_CANCELLED");
    assert.strictEqual(acked, true);
    assert.strictEqual(adapterExecuted, false, "Adapter must not execute when scan is cancelled");
  });

  test("11. DiscoveryJobConsumer drops job when scan is already in a terminal state", async () => {
    const scanId = crypto.randomUUID();
    const mockApiClient: DiscoveryApiClient = {
      async getScan(sId) {
        return { id: sId, status: ScanStatus.COMPLETED, userId: "user-123" };
      },
      async postResult() {
        return { success: true };
      }
    };

    const consumer = new DiscoveryJobConsumer({
      internalApiKey: "test-key-32-chars-long-secret",
      discoveryBaseUrl: "http://localhost:4004",
      isProduction: false,
      apiClient: mockApiClient
    });

    const job: DiscoveryJob = {
      jobId: crypto.randomUUID(),
      scanId,
      sourceCheckId: crypto.randomUUID(),
      sourceId: crypto.randomUUID(),
      identifierFingerprint: "fingerprint-sha256-mock-digest-64chars-long-00000000000000000000",
      identifierType: "PHONE_NUMBER",
      correlationId: "corr-terminal-test",
      attempt: 1,
      maxRetries: 3,
      createdAt: new Date().toISOString()
    };

    let acked = false;
    const res = await consumer.processJob(job, () => { acked = true; }, () => {});
    assert.strictEqual(res.outcome, "ABORTED_SCAN_TERMINAL");
    assert.strictEqual(acked, true);
  });

  test("12. CircuitBreaker trips to OPEN after consecutive failures and enters cooldown", () => {
    const cb = new CircuitBreaker({ failureThreshold: 3, cooldownPeriodMs: 500 });
    const sourceId = "source-failing-001";

    assert.strictEqual(cb.canExecute(sourceId), true);
    assert.strictEqual(cb.getState(sourceId), "CLOSED");

    // Record failures up to threshold
    cb.recordFailure(sourceId);
    cb.recordFailure(sourceId);
    assert.strictEqual(cb.getState(sourceId), "CLOSED");

    // 3rd failure trips the breaker
    cb.recordFailure(sourceId);
    assert.strictEqual(cb.getState(sourceId), "OPEN");
    assert.strictEqual(cb.canExecute(sourceId), false, "Circuit breaker OPEN must block execution");

    // Record success resets state
    cb.recordSuccess(sourceId);
    assert.strictEqual(cb.getState(sourceId), "CLOSED");
    assert.strictEqual(cb.canExecute(sourceId), true);
  });

  test("13. DiscoveryJobConsumer reports SOURCE_UNAVAILABLE when CircuitBreaker is tripped", async () => {
    const sourceId = crypto.randomUUID();
    const postedResults: any[] = [];

    const mockApiClient: DiscoveryApiClient = {
      async getScan(sId) {
        return { id: sId, status: ScanStatus.RUNNING, userId: "user-123" };
      },
      async postResult(_sId, payload) {
        postedResults.push(payload);
        return { success: true };
      }
    };

    const consumer = new DiscoveryJobConsumer({
      internalApiKey: "test-key-32-chars-long-secret",
      discoveryBaseUrl: "http://localhost:4004",
      isProduction: false,
      apiClient: mockApiClient
    });

    // Trip the breaker manually
    const cb = consumer.getCircuitBreaker();
    for (let i = 0; i < 5; i++) {
      cb.recordFailure(sourceId);
    }
    assert.strictEqual(cb.getState(sourceId), "OPEN");

    const job: DiscoveryJob = {
      jobId: crypto.randomUUID(),
      scanId: crypto.randomUUID(),
      sourceCheckId: crypto.randomUUID(),
      sourceId,
      identifierFingerprint: "fingerprint-sha256-mock-digest-64chars-long-00000000000000000000",
      identifierType: "PHONE_NUMBER",
      correlationId: "corr-cb-test",
      attempt: 1,
      maxRetries: 3,
      createdAt: new Date().toISOString()
    };

    let acked = false;
    const res = await consumer.processJob(job, () => { acked = true; }, () => {});

    assert.strictEqual(res.outcome, "CIRCUIT_BREAKER_OPEN");
    assert.strictEqual(acked, true);
    assert.strictEqual(postedResults.length, 1);
    assert.strictEqual(postedResults[0].matchStatus, DiscoveryMatchStatus.SOURCE_UNAVAILABLE);
  });

  test("14. Invalid job schema is rejected and routed to Dead Letter Queue", async () => {
    const eventBus = new InMemoryEventBus();
    const consumer = new DiscoveryJobConsumer({
      internalApiKey: "test-key-32-chars-long-secret",
      discoveryBaseUrl: "http://localhost:4004",
      isProduction: false,
      eventBus
    });

    const invalidJob = {
      jobId: "not-a-valid-uuid",
      scanId: "invalid",
      attempt: "one"
    };

    let acked = false;
    const res = await consumer.processJob(invalidJob, () => { acked = true; }, () => {});

    assert.strictEqual(res.outcome, "SCHEMA_VALIDATION_FAILED");
    assert.strictEqual(acked, true);
    assert.strictEqual(eventBus.getDeadLetterCount("jobs.discovery.source-check"), 1);
  });

  test("15. Retryable adapter failure under maxRetries calls nack with requeue", async () => {
    const mockApiClient: DiscoveryApiClient = {
      async getScan(sId) {
        return { id: sId, status: ScanStatus.RUNNING, userId: "user-123" };
      },
      async postResult() {
        return { success: true };
      }
    };

    const consumer = new DiscoveryJobConsumer({
      internalApiKey: "test-key-32-chars-long-secret",
      discoveryBaseUrl: "http://localhost:4004",
      isProduction: false,
      apiClient: mockApiClient
    });

    consumer.setDefaultAdapter(async () => {
      throw new Error("Upstream gateway 502 Bad Gateway");
    });

    const job: DiscoveryJob = {
      jobId: crypto.randomUUID(),
      scanId: crypto.randomUUID(),
      sourceCheckId: crypto.randomUUID(),
      sourceId: crypto.randomUUID(),
      identifierFingerprint: "fingerprint-sha256-mock-digest-64chars-long-00000000000000000000",
      identifierType: "PHONE_NUMBER",
      correlationId: "corr-retry-test",
      attempt: 1, // attempt 1 of 3
      maxRetries: 3,
      createdAt: new Date().toISOString()
    };

    let acked = false;
    let requeued = false;
    const res = await consumer.processJob(
      job,
      () => { acked = true; },
      (rq) => { requeued = Boolean(rq); }
    );

    assert.strictEqual(res.outcome, "SCHEDULED_RETRY");
    assert.strictEqual(acked, false);
    assert.strictEqual(requeued, true, "Retryable failure under maxRetries must requeue");
  });

  test("16. Durable Idempotency: When discovery API reports ALREADY_COMPLETED, worker acknowledges and suppresses adapter", async () => {
    let adapterCalled = false;
    const mockApiClient: DiscoveryApiClient = {
      async getScan(sId) {
        return { id: sId, status: ScanStatus.RUNNING, userId: "user-123" };
      },
      async postResult() {
        return { success: true };
      },
      async claimJob() {
        // Discovery API indicates this job was already completed by earlier run
        return { canExecute: false, disposition: "ALREADY_COMPLETED" };
      }
    };

    const consumer = new DiscoveryJobConsumer({
      internalApiKey: "test-key-32-chars-long-secret",
      discoveryBaseUrl: "http://localhost:4004",
      isProduction: false,
      apiClient: mockApiClient
    });

    consumer.setDefaultAdapter(async () => {
      adapterCalled = true;
      return {
        matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
        confidenceLevel: DiscoveryConfidenceLevel.HIGH,
        evidenceDigestSha256: "0".repeat(64),
        observedUrl: "https://mock.url"
      };
    });

    const job: DiscoveryJob = {
      jobId: crypto.randomUUID(),
      scanId: crypto.randomUUID(),
      sourceCheckId: crypto.randomUUID(),
      sourceId: crypto.randomUUID(),
      identifierFingerprint: "fingerprint-sha256-mock-digest-64chars-long-00000000000000000000",
      identifierType: "PHONE_NUMBER",
      correlationId: "corr-durable-idem-test",
      attempt: 1,
      maxRetries: 3,
      createdAt: new Date().toISOString()
    };

    let acked = false;
    let nacked = false;
    const res = await consumer.processJob(
      job,
      () => { acked = true; },
      () => { nacked = true; }
    );

    assert.strictEqual(res.outcome, "DURABLE_IDEMPOTENT_DUPLICATE");
    assert.strictEqual(acked, true);
    assert.strictEqual(nacked, false);
    assert.strictEqual(adapterCalled, false, "Adapter must not be executed for already-completed job");
  });

  test("17. Concurrent Worker Execution Guard: When discovery API reports LOCKED_BY_ANOTHER_WORKER, worker nacks for redelivery", async () => {
    let adapterCalled = false;
    const mockApiClient: DiscoveryApiClient = {
      async getScan(sId) {
        return { id: sId, status: ScanStatus.RUNNING, userId: "user-123" };
      },
      async postResult() {
        return { success: true };
      },
      async claimJob() {
        // Another worker instance holds the active lease
        return { canExecute: false, disposition: "LOCKED_BY_ANOTHER_WORKER" };
      }
    };

    const consumer = new DiscoveryJobConsumer({
      internalApiKey: "test-key-32-chars-long-secret",
      discoveryBaseUrl: "http://localhost:4004",
      isProduction: false,
      apiClient: mockApiClient
    });

    consumer.setDefaultAdapter(async () => {
      adapterCalled = true;
      return {
        matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
        confidenceLevel: DiscoveryConfidenceLevel.HIGH,
        evidenceDigestSha256: "0".repeat(64),
        observedUrl: "https://mock.url"
      };
    });

    const job: DiscoveryJob = {
      jobId: crypto.randomUUID(),
      scanId: crypto.randomUUID(),
      sourceCheckId: crypto.randomUUID(),
      sourceId: crypto.randomUUID(),
      identifierFingerprint: "fingerprint-sha256-mock-digest-64chars-long-00000000000000000000",
      identifierType: "PHONE_NUMBER",
      correlationId: "corr-locked-test",
      attempt: 1,
      maxRetries: 3,
      createdAt: new Date().toISOString()
    };

    let acked = false;
    let requeued = false;
    const res = await consumer.processJob(
      job,
      () => { acked = true; },
      (rq) => { requeued = Boolean(rq); }
    );

    assert.strictEqual(res.outcome, "LOCKED_BY_ANOTHER_WORKER");
    assert.strictEqual(acked, false);
    assert.strictEqual(requeued, true, "Locked job must be nacked with requeue for later delivery");
    assert.strictEqual(adapterCalled, false);
  });

  test("18. Delayed Retry with EventBus: Enqueues attempt + 1 with backoff delay and acknowledges original message", async () => {
    const eventBus = new InMemoryEventBus();
    const mockApiClient: DiscoveryApiClient = {
      async getScan(sId) {
        return { id: sId, status: ScanStatus.RUNNING, userId: "user-123" };
      },
      async postResult() {
        return { success: true };
      }
    };

    const consumer = new DiscoveryJobConsumer({
      internalApiKey: "test-key-32-chars-long-secret",
      discoveryBaseUrl: "http://localhost:4004",
      isProduction: false,
      apiClient: mockApiClient,
      eventBus
    });

    consumer.setDefaultAdapter(async () => {
      throw new Error("Temporary network glitch");
    });

    const job: DiscoveryJob = {
      jobId: crypto.randomUUID(),
      scanId: crypto.randomUUID(),
      sourceCheckId: crypto.randomUUID(),
      sourceId: crypto.randomUUID(),
      identifierFingerprint: "fingerprint-sha256-mock-digest-64chars-long-00000000000000000000",
      identifierType: "PHONE_NUMBER",
      correlationId: "corr-delayed-retry-test",
      attempt: 1,
      maxRetries: 3,
      createdAt: new Date().toISOString()
    };

    let acked = false;
    const res = await consumer.processJob(
      job,
      () => { acked = true; },
      () => {}
    );

    assert.strictEqual(res.outcome, "SCHEDULED_RETRY");
    // With eventBus or real RabbitMQ, original delivery is acked because delayed retry job is enqueued
    assert.strictEqual(acked, true);
  });

  test("19. Terminal Failure Disposition: Exhausted retries updates disposition and dead-letters job", async () => {
    const eventBus = new InMemoryEventBus();
    let dispositionRecorded: string | null = null;
    const mockApiClient: DiscoveryApiClient = {
      async getScan(sId) {
        return { id: sId, status: ScanStatus.RUNNING, userId: "user-123" };
      },
      async postResult() {
        return { success: true };
      },
      async updateJobDisposition(_scanId, _jobId, payload) {
        dispositionRecorded = payload.status;
      }
    };

    const consumer = new DiscoveryJobConsumer({
      internalApiKey: "test-key-32-chars-long-secret",
      discoveryBaseUrl: "http://localhost:4004",
      isProduction: false,
      apiClient: mockApiClient,
      eventBus
    });

    consumer.setDefaultAdapter(async () => {
      throw new Error("Permanent fatal error");
    });

    const job: DiscoveryJob = {
      jobId: crypto.randomUUID(),
      scanId: crypto.randomUUID(),
      sourceCheckId: crypto.randomUUID(),
      sourceId: crypto.randomUUID(),
      identifierFingerprint: "fingerprint-sha256-mock-digest-64chars-long-00000000000000000000",
      identifierType: "PHONE_NUMBER",
      correlationId: "corr-exhausted-test",
      attempt: 3, // Already at max retries
      maxRetries: 3,
      createdAt: new Date().toISOString()
    };

    let acked = false;
    const res = await consumer.processJob(
      job,
      () => { acked = true; },
      () => {}
    );

    assert.strictEqual(res.outcome, "EXHAUSTED_RETRIES");
    assert.strictEqual(acked, true);
    assert.strictEqual(dispositionRecorded, "TERMINAL_FAILURE");
    assert.strictEqual(eventBus.getDeadLetterCount("jobs.discovery.source-check"), 1);
  });
});
