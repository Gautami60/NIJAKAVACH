import * as crypto from "node:crypto";
import {
  DiscoveryJob,
  DiscoveryJobSchema,
  IngestScanResultInput
} from "@nijakavach/contracts";
import {
  DiscoveryMatchStatus,
  DiscoveryConfidenceLevel,
  ScanStatus
} from "@nijakavach/shared-types";
import {
  IdempotencyTracker,
  calculateBackoffWithJitter,
  RabbitMQClient,
  RabbitMQTopology,
  InMemoryEventBus
} from "@nijakavach/event-contracts";
import { createLogger } from "@nijakavach/logger";
import { CircuitBreaker } from "./circuit-breaker";

const logger = createLogger("discovery-job-consumer");

export interface DiscoveryApiClient {
  getScan(scanId: string, correlationId: string): Promise<{ id: string; status: ScanStatus; userId: string } | null>;
  postResult(scanId: string, payload: IngestScanResultInput, correlationId: string): Promise<{ success: boolean; data?: any }>;
  claimJob?(
    scanId: string,
    jobId: string,
    payload: { sourceCheckId: string; workerId: string; attempt: number; leaseDurationMs?: number },
    correlationId: string
  ): Promise<{ canExecute: boolean; disposition: string }>;
  updateJobDisposition?(
    scanId: string,
    jobId: string,
    payload: { status: string; lastError?: string },
    correlationId: string
  ): Promise<void>;
}

export interface DiscoveryJobAdapterResult {
  matchStatus: DiscoveryMatchStatus;
  confidenceLevel: DiscoveryConfidenceLevel;
  evidenceDigestSha256: string;
  observedUrl: string;
  rawSnippet?: string;
  metadata?: Record<string, unknown>;
  isSynthetic?: boolean;
}

export type DiscoveryJobAdapter = (job: DiscoveryJob) => Promise<DiscoveryJobAdapterResult>;

export interface ConsumerConfig {
  internalApiKey: string;
  discoveryBaseUrl: string;
  isProduction: boolean;
  workerId?: string;
  maxRetries?: number;
  jobTimeoutMs?: number;
  apiClient?: DiscoveryApiClient;
  rabbitClient?: RabbitMQClient | null;
  eventBus?: InMemoryEventBus | null;
}

export class DiscoveryJobConsumer {
  private config: ConsumerConfig;
  private workerId: string;
  private idempotency = new IdempotencyTracker();
  private circuitBreaker = new CircuitBreaker();
  private adapters = new Map<string, DiscoveryJobAdapter>();
  private defaultAdapter: DiscoveryJobAdapter | null = null;

  constructor(config: ConsumerConfig) {
    this.config = {
      maxRetries: 3,
      jobTimeoutMs: 15000,
      ...config
    };
    this.workerId = config.workerId || `worker-${crypto.randomUUID()}`;
  }

  registerAdapter(sourceIdOrSlug: string, adapter: DiscoveryJobAdapter): void {
    this.adapters.set(sourceIdOrSlug, adapter);
  }

  setDefaultAdapter(adapter: DiscoveryJobAdapter): void {
    this.defaultAdapter = adapter;
  }

  getCircuitBreaker(): CircuitBreaker {
    return this.circuitBreaker;
  }

  getIdempotencyTracker(): IdempotencyTracker {
    return this.idempotency;
  }

  async processJob(
    rawJob: unknown,
    ack: () => void,
    nack: (requeue?: boolean) => void
  ): Promise<{ processed: boolean; outcome: string }> {
    // 1. Contract Validation
    const parseResult = DiscoveryJobSchema.safeParse(rawJob);
    if (!parseResult.success) {
      logger.error("Invalid discovery job schema received. Routing to DLQ.", {
        errors: parseResult.error.format()
      });
      this.routeToDeadLetter(rawJob, "INVALID_JOB_SCHEMA");
      ack();
      return { processed: false, outcome: "SCHEMA_VALIDATION_FAILED" };
    }

    const job = parseResult.data;
    const { correlationId, jobId, scanId, sourceId, sourceCheckId } = job;

    // 2. Durable Idempotency Check (in-memory fast filter + durable database check)
    if (this.idempotency.has(jobId)) {
      logger.info(`Job ${jobId} already processed (in-memory idempotency deduplicated)`, {
        correlationId,
        jobId,
        scanId
      });
      ack();
      return { processed: true, outcome: "IDEMPOTENT_DUPLICATE" };
    }

    const claim = await this.claimJobLease(scanId, jobId, sourceCheckId, job.attempt, correlationId);
    if (!claim.canExecute) {
      if (claim.disposition === "ALREADY_COMPLETED") {
        logger.info(`Job ${jobId} already completed in durable database (deduplicated). Acknowledging.`, {
          correlationId,
          jobId,
          scanId
        });
        this.idempotency.mark(jobId, 86400000);
        ack();
        return { processed: true, outcome: "DURABLE_IDEMPOTENT_DUPLICATE" };
      }
      if (claim.disposition === "TERMINAL_FAILURE") {
        logger.warn(`Job ${jobId} previously suffered terminal failure in durable database. Dropping.`, {
          correlationId,
          jobId
        });
        ack();
        return { processed: false, outcome: "TERMINAL_FAILURE" };
      }
      if (claim.disposition === "LOCKED_BY_ANOTHER_WORKER") {
        logger.warn(`Job ${jobId} is currently locked by another worker. Nacking for redelivery.`, {
          correlationId,
          jobId
        });
        nack(true);
        return { processed: false, outcome: "LOCKED_BY_ANOTHER_WORKER" };
      }
    }

    logger.info(`Worker picked up discovery job [attempt ${job.attempt}/${job.maxRetries}]`, {
      correlationId,
      jobId,
      scanId,
      sourceId,
      sourceCheckId
    });

    // 3. Pre-execution State Verification via Discovery Service
    const scan = await this.fetchScanState(scanId, correlationId);
    if (!scan) {
      logger.warn(`Scan ${scanId} not found. Dropping unparented job.`, { correlationId, jobId });
      ack();
      return { processed: false, outcome: "SCAN_NOT_FOUND" };
    }

    if (scan.status === ScanStatus.CANCELLED) {
      logger.info(`Scan ${scanId} has been CANCELLED by user. Aborting job execution.`, {
        correlationId,
        jobId,
        scanId
      });
      ack();
      return { processed: true, outcome: "ABORTED_SCAN_CANCELLED" };
    }

    if (
      scan.status === ScanStatus.COMPLETED ||
      scan.status === ScanStatus.PARTIALLY_COMPLETED ||
      scan.status === ScanStatus.FAILED ||
      scan.status === ScanStatus.REJECTED
    ) {
      logger.info(`Scan ${scanId} is already in terminal state '${scan.status}'. Dropping job.`, {
        correlationId,
        jobId,
        scanId
      });
      ack();
      return { processed: true, outcome: "ABORTED_SCAN_TERMINAL" };
    }

    // 4. Circuit Breaker Evaluation
    if (!this.circuitBreaker.canExecute(sourceId)) {
      logger.warn(`Circuit breaker OPEN for source ${sourceId}. Reporting SOURCE_UNAVAILABLE without request.`, {
        correlationId,
        jobId,
        sourceId
      });

      await this.submitResult(
        scanId,
        {
          sourceCheckId,
          sourceId,
          matchStatus: DiscoveryMatchStatus.SOURCE_UNAVAILABLE,
          confidenceLevel: DiscoveryConfidenceLevel.LOW,
          evidenceSha256: "0".repeat(64),
          observedUrl: "https://unavailable.source.internal",
          rawSnippet: "Source circuit breaker tripped; query blocked",
          metadata: { reason: "CIRCUIT_BREAKER_OPEN" }
        },
        correlationId
      );

      this.idempotency.mark(jobId, 86400000);
      ack();
      return { processed: true, outcome: "CIRCUIT_BREAKER_OPEN" };
    }

    // 5. Adapter Selection & Execution
    let adapter = this.adapters.get(sourceId) || this.defaultAdapter;
    if (!adapter) {
      if (this.config.isProduction) {
        logger.error(`No verified production adapter registered for source ${sourceId}. Rejecting job.`, {
          correlationId,
          jobId,
          sourceId
        });
        await this.submitResult(
          scanId,
          {
            sourceCheckId,
            sourceId,
            matchStatus: DiscoveryMatchStatus.SOURCE_RESTRICTED,
            confidenceLevel: DiscoveryConfidenceLevel.LOW,
            evidenceSha256: "0".repeat(64),
            observedUrl: "https://restricted.source.internal",
            rawSnippet: "Prohibited or unconfigured source access method"
          },
          correlationId
        );
        this.routeToDeadLetter(job, "NO_REGISTERED_ADAPTER");
        ack();
        return { processed: false, outcome: "NO_ADAPTER_REGISTERED" };
      }
      // In test/dev mode: default to synthetic adapter
      adapter = async (j) => ({
        matchStatus: DiscoveryMatchStatus.MATCH_CANDIDATE,
        confidenceLevel: DiscoveryConfidenceLevel.MEDIUM,
        evidenceDigestSha256: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
        observedUrl: `https://test-registry.local/profile/${j.identifierFingerprint.slice(0, 16)}`,
        rawSnippet: "SYNTHETIC TEST EVIDENCE - NOT REAL EXPOSURE",
        isSynthetic: true
      });
    }

    // 6. Execute with Timeout Guard
    try {
      const adapterResult = await Promise.race([
        adapter(job),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Adapter timed out after ${this.config.jobTimeoutMs}ms`)), this.config.jobTimeoutMs)
        )
      ]);

      // Record successful execution
      this.circuitBreaker.recordSuccess(sourceId);

      // Ingest result into Discovery Service
      await this.submitResult(
        scanId,
        {
          sourceCheckId,
          sourceId,
          matchStatus: adapterResult.matchStatus,
          confidenceLevel: adapterResult.confidenceLevel,
          evidenceSha256: adapterResult.evidenceDigestSha256,
          observedUrl: adapterResult.observedUrl,
          rawSnippet: adapterResult.rawSnippet,
          metadata: adapterResult.metadata
        },
        correlationId
      );

      await this.updateJobDisposition(scanId, jobId, "SUCCEEDED", undefined, correlationId);
      this.idempotency.mark(jobId, 86400000);
      ack();
      logger.info(`Discovery job ${jobId} completed and ingested successfully`, { correlationId, jobId, scanId });
      return { processed: true, outcome: "COMPLETED" };
    } catch (err: any) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      this.circuitBreaker.recordFailure(sourceId);

      logger.error(`Discovery job execution error: ${errorMessage}`, {
        correlationId,
        jobId,
        scanId,
        sourceId,
        attempt: job.attempt
      });

      // Check retry limits
      if (job.attempt >= job.maxRetries) {
        logger.error(`Exceeded max retries (${job.maxRetries}). Submitting FAILED check and routing to DLQ.`, {
          correlationId,
          jobId
        });

        await this.submitResult(
          scanId,
          {
            sourceCheckId,
            sourceId,
            matchStatus: DiscoveryMatchStatus.EXECUTION_FAILED,
            confidenceLevel: DiscoveryConfidenceLevel.LOW,
            evidenceSha256: "0".repeat(64),
            observedUrl: "https://failed.execution.internal",
            rawSnippet: `Execution failed after ${job.attempt} attempts: ${errorMessage}`
          },
          correlationId
        );

        await this.updateJobDisposition(scanId, jobId, "TERMINAL_FAILURE", errorMessage, correlationId);
        this.routeToDeadLetter(job, errorMessage);
        ack();
        return { processed: false, outcome: "EXHAUSTED_RETRIES" };
      }

      // Retryable failure: schedule backoff delay and persist retryable failure state
      await this.updateJobDisposition(scanId, jobId, "RETRYABLE_FAILURE", errorMessage, correlationId);
      const backoffDelay = calculateBackoffWithJitter(job.attempt, 500, 10000);
      logger.info(`Scheduling retry for job ${jobId} (attempt ${job.attempt + 1}) in ${backoffDelay}ms`, {
        correlationId,
        jobId,
        backoffDelay
      });

      const nextJob = { ...job, attempt: job.attempt + 1 };
      if (this.config.rabbitClient) {
        await this.config.rabbitClient.publishRetryJob(nextJob, backoffDelay, correlationId);
        ack();
      } else if (this.config.eventBus) {
        await this.config.eventBus.scheduleDelayedJob(
          RabbitMQTopology.QUEUE_DISCOVERY_SOURCE_CHECK,
          nextJob,
          correlationId,
          backoffDelay
        );
        ack();
      } else {
        nack(true);
      }
      return { processed: false, outcome: "SCHEDULED_RETRY" };
    }
  }

  private async claimJobLease(
    scanId: string,
    jobId: string,
    sourceCheckId: string,
    attempt: number,
    correlationId: string
  ): Promise<{ canExecute: boolean; disposition: string }> {
    if (this.config.apiClient?.claimJob) {
      return this.config.apiClient.claimJob(
        scanId,
        jobId,
        { sourceCheckId, workerId: this.workerId, attempt },
        correlationId
      );
    }

    try {
      const res = await fetch(`${this.config.discoveryBaseUrl}/v1/scans/${scanId}/jobs/${jobId}/claim`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-internal-service-key": this.config.internalApiKey,
          "x-correlation-id": correlationId
        },
        body: JSON.stringify({
          sourceCheckId,
          workerId: this.workerId,
          attempt
        })
      });

      if (!res.ok) {
        logger.warn(`Failed to claim job lease on discovery service: HTTP ${res.status}`);
        return { canExecute: true, disposition: "FALLBACK_ALLOW" };
      }

      const json: any = await res.json();
      return json.data || { canExecute: true, disposition: "GRANTED" };
    } catch (err: any) {
      logger.warn(`Error claiming job lease: ${err.message}. Proceeding with local idempotency.`);
      return { canExecute: true, disposition: "FALLBACK_ALLOW" };
    }
  }

  private async updateJobDisposition(
    scanId: string,
    jobId: string,
    status: string,
    lastError?: string,
    correlationId?: string
  ): Promise<void> {
    const cid = correlationId || "corr-unknown";
    if (this.config.apiClient?.updateJobDisposition) {
      await this.config.apiClient.updateJobDisposition(scanId, jobId, { status, lastError }, cid);
      return;
    }

    try {
      await fetch(`${this.config.discoveryBaseUrl}/v1/scans/${scanId}/jobs/${jobId}/disposition`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-internal-service-key": this.config.internalApiKey,
          "x-correlation-id": cid
        },
        body: JSON.stringify({ status, lastError })
      });
    } catch (err: any) {
      logger.warn(`Error updating job disposition (${status}): ${err.message}`);
    }
  }

  private async fetchScanState(
    scanId: string,
    correlationId: string
  ): Promise<{ id: string; status: ScanStatus; userId: string } | null> {
    if (this.config.apiClient) {
      return this.config.apiClient.getScan(scanId, correlationId);
    }

    try {
      const res = await fetch(`${this.config.discoveryBaseUrl}/v1/scans/${scanId}`, {
        headers: {
          "x-internal-service-key": this.config.internalApiKey,
          "x-correlation-id": correlationId
        }
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        logger.warn(`Discovery service returned ${res.status} when fetching scan ${scanId}`);
        return null;
      }
      const json: any = await res.json();
      return json.data;
    } catch (err: any) {
      logger.error(`Failed to reach discovery service to verify scan state: ${err.message}`, { correlationId });
      return null;
    }
  }

  private async submitResult(
    scanId: string,
    payload: IngestScanResultInput,
    correlationId: string
  ): Promise<void> {
    if (this.config.apiClient) {
      await this.config.apiClient.postResult(scanId, payload, correlationId);
      return;
    }

    const res = await fetch(`${this.config.discoveryBaseUrl}/v1/scans/${scanId}/results`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-service-key": this.config.internalApiKey,
        "x-correlation-id": correlationId
      },
      body: JSON.stringify(payload)
    });

    if (!res.ok && res.status !== 409) {
      const text = await res.text();
      throw new Error(`Discovery service rejected result ingestion (${res.status}): ${text}`);
    }
  }

  private routeToDeadLetter(payload: any, reason: string): void {
    if (this.config.eventBus) {
      this.config.eventBus.routeToDeadLetter(RabbitMQTopology.QUEUE_DISCOVERY_SOURCE_CHECK, payload, reason);
    }
  }
}
