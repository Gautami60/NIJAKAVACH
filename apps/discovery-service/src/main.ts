import * as http from "node:http";
import * as crypto from "node:crypto";
import { Pool } from "pg";
import { validateEnv, BaseEnvSchema } from "@nijakavach/config";
import { createLogger } from "@nijakavach/logger";
import { HealthChecker, generateCorrelationId } from "@nijakavach/observability";
import {
  CreateScanRequestSchema,
  CancelScanRequestSchema,
  IngestScanResultSchema,
  DiscoveryJob
} from "@nijakavach/contracts";
import { validateInternalServiceKey } from "@nijakavach/security";
import {
  ScanStatus,
  SourceCheckStatus,
  DiscoveryMatchStatus,
  DiscoveryReviewStatus,
  DiscoveryConfidenceLevel
} from "@nijakavach/shared-types";
import { EventTypes, InMemoryEventBus, RabbitMQClient, createOutboxMessage } from "@nijakavach/event-contracts";

import {
  createDatabasePool,
  closeDatabasePool,
  checkDatabaseHealth,
  withTransaction
} from "./db/pool";
import { DiscoveryMigrator } from "./db/migrator";
import {
  RepositoryBundle,
  DiscoveryScanRecord,
  SourceCheckRecord,
  OutboxMessage,
  WorkerExecutionStatus
} from "./repositories/interfaces";
import {
  PostgresScanRepository,
  PostgresSourceCheckRepository,
  PostgresScanResultRepository,
  PostgresOutboxRepository,
  PostgresWorkerJobExecutionRepository
} from "./repositories/postgres-repositories";
import { createMemoryRepositories } from "./repositories/memory-repositories";
import { ScanStateMachine } from "./services/scan-state-machine";
import {
  ConsentWithdrawnPayloadSchema,
  EventEnvelope
} from "@nijakavach/event-contracts";
import { ConsentPurpose } from "@nijakavach/shared-types";
import {
  DiscoveryEligibilityService,
  UserServiceClient,
  SourceRegistryClient,
  EligibleSource
} from "./services/eligibility-service";
import { OutboxDispatcherService } from "./services/outbox-dispatcher-service";
import { ScanReconciler } from "./services/scan-reconciler";

export interface ICaseManagementClient {
  deliverFinding(params: {
    scanId: string;
    sourceCheckId: string;
    userId: string;
    identifierFingerprint: string;
    maskedIdentifier: string;
    sourceId: string;
    sourceName: string;
    sourceUrl: string;
    matchStatus: DiscoveryMatchStatus;
    confidenceLevel: DiscoveryConfidenceLevel;
    evidenceSha256: string;
    evidenceData?: string;
    observedUrl?: string;
    rawSnippet?: string | null;
    correlationId: string;
  }): Promise<void>;
}

export interface DiscoveryServiceOptions {
  port?: number;
  internalApiKey?: string;
  usePostgres?: boolean;
  pool?: Pool;
  repositories?: RepositoryBundle;
  userClient?: UserServiceClient;
  sourceClient?: SourceRegistryClient;
  caseManagementClient?: ICaseManagementClient;
  eventBus?: InMemoryEventBus;
  rabbitClient?: RabbitMQClient;
  startDispatcher?: boolean;
}

export function createDiscoveryServer(options?: DiscoveryServiceOptions) {
  const env = validateEnv(BaseEnvSchema);
  const internalApiKey = options?.internalApiKey || env.INTERNAL_SERVICE_API_KEY;
  const logger = createLogger("discovery-service", env.LOG_LEVEL);
  const healthChecker = new HealthChecker("discovery-service");
  const eventBus = options?.eventBus || new InMemoryEventBus();

  const isProduction = process.env.NODE_ENV === "production";
  const usePostgres = options?.usePostgres ?? (process.env.USE_POSTGRES === "true" || isProduction);

  let dbPool: Pool | undefined = options?.pool;
  let repos: RepositoryBundle;
  let migrator: DiscoveryMigrator | undefined;

  if (usePostgres) {
    if (!dbPool) {
      try {
        dbPool = createDatabasePool();
      } catch (err: any) {
        if (isProduction) {
          logger.error("FATAL: Failed to initialize PostgreSQL pool in production mode", { error: err.message });
          throw err;
        }
        logger.warn("PostgreSQL unconfigured; using in-memory repository bundle for non-production execution");
      }
    }

    if (dbPool) {
      migrator = new DiscoveryMigrator(dbPool);
      repos = {
        scans: new PostgresScanRepository(dbPool),
        sourceChecks: new PostgresSourceCheckRepository(dbPool),
        scanResults: new PostgresScanResultRepository(dbPool),
        outbox: new PostgresOutboxRepository(dbPool),
        workerExecutions: new PostgresWorkerJobExecutionRepository(dbPool)
      };

      healthChecker.registerComponentCheck("discovery_db_pool", async () => {
        const health = await checkDatabaseHealth(dbPool!);
        return {
          status: health.isHealthy ? "UP" : "DOWN",
          message: health.isHealthy ? `Latency: ${health.latencyMs}ms` : health.error || "Connection failed"
        };
      });
    } else {
      repos = options?.repositories || createMemoryRepositories();
    }
  } else {
    repos = options?.repositories || createMemoryRepositories();
    healthChecker.registerComponentCheck("discovery_store", async () => ({
      status: "UP",
      message: "In-memory repository bundle active (non-production mode)"
    }));
  }

  // Fallback / default clients for user and source registry services
  const defaultUserClient: UserServiceClient = options?.userClient || {
    async verifyEligibility(params) {
      return {
        eligible: true,
        identifierFingerprint: crypto.createHash("sha256").update(params.identifierId).digest("hex"),
        identifierType: "PHONE_NUMBER"
      };
    }
  };

  const defaultSourceClient: SourceRegistryClient = options?.sourceClient || {
    async getEligibleSources(params) {
      const verifiedSources: EligibleSource[] = [
        { id: "11111111-2222-3333-4444-555555555551", name: "Verified Indian Public Registry", slug: "ind-pub-reg", accessMethod: "AUTHORIZED_QUERY" },
        { id: "11111111-2222-3333-4444-555555555552", name: "Official B2B Business Directory", slug: "ind-b2b-dir", accessMethod: "OFFICIAL_API" }
      ];
      if (params.requestedSourceIds && params.requestedSourceIds.length > 0) {
        return verifiedSources.filter((s) => params.requestedSourceIds!.includes(s.id));
      }
      return verifiedSources;
    }
  };

  const defaultCaseClient: ICaseManagementClient = options?.caseManagementClient || {
    async deliverFinding(params) {
      const caseUrl = process.env.CASE_MANAGEMENT_URL || "http://localhost:4005";
      try {
        await fetch(`${caseUrl}/v1/cases/ingest`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Service-Key": internalApiKey,
            "X-Correlation-Id": params.correlationId
          },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(2000)
        });
      } catch (err: any) {
        logger.warn("Case Management delivery attempt failed", {
          error: err.message,
          sourceCheckId: params.sourceCheckId
        });
      }
    }
  };

  const eligibilityService = new DiscoveryEligibilityService(defaultUserClient, defaultSourceClient);
  const scanReconciler = new ScanReconciler(repos.scans, repos.sourceChecks, repos.outbox);

  const dispatcher = new OutboxDispatcherService({
    outboxRepo: repos.outbox,
    rabbitClient: options?.rabbitClient,
    eventBus,
    batchSize: 20,
    pollIntervalMs: 1500
  });

  if (options?.startDispatcher !== false) {
    dispatcher.start();
  }

  const handleConsentWithdrawn = async (
    payload: { userId: string; purpose: ConsentPurpose; consentId: string; withdrawnAt: string; reason?: string },
    cid: string
  ): Promise<number> => {
    if (payload.purpose !== ConsentPurpose.DISCOVERY_SCAN) {
      return 0;
    }

    logger.info("Processing consent withdrawal for user discovery scans", {
      correlationId: cid,
      userId: payload.userId,
      purpose: payload.purpose
    });

    const userScans = await repos.scans.findByUserId(payload.userId, { limit: 100 });
    let cancelledCount = 0;
    const now = payload.withdrawnAt || new Date().toISOString();
    const reason = payload.reason || "Consent withdrawn by user for purpose PURPOSE_DISCOVERY_SCAN";

    for (const scan of userScans.scans) {
      if (!ScanStateMachine.isTerminal(scan.status)) {
        await repos.scans.updateStatus(scan.id, ScanStatus.CANCELLED, {
          cancelledAt: now,
          cancellationReason: reason
        });
        await repos.sourceChecks.cancelPendingForScan(scan.id);

        const outboxCancel = createOutboxMessage(
          "scan",
          scan.id,
          EventTypes.SCAN_CANCELLED,
          { scanId: scan.id, userId: payload.userId, cancellationReason: reason, cancelledAt: now },
          cid
        );
        await repos.outbox.insert(outboxCancel);
        cancelledCount++;

        logger.info(`Terminated active discovery scan ${scan.id} due to consent withdrawal`, {
          correlationId: cid,
          scanId: scan.id,
          userId: payload.userId
        });
      }
    }

    return cancelledCount;
  };

  eventBus.subscribe(EventTypes.CONSENT_WITHDRAWN, async (envelope: EventEnvelope<any>) => {
    try {
      const parsed = ConsentWithdrawnPayloadSchema.safeParse(envelope.data);
      if (parsed.success) {
        await handleConsentWithdrawn(parsed.data, envelope.correlationid || generateCorrelationId());
      }
    } catch (err: any) {
      logger.error(`Error handling consent.withdrawn event: ${err.message}`);
    }
  });

  const server = http.createServer(async (req, res) => {
    const correlationId = (req.headers["x-correlation-id"] as string) || generateCorrelationId();
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Correlation-Id", correlationId);

    const sendJson = (statusCode: number, payload: unknown) => {
      res.writeHead(statusCode);
      res.end(JSON.stringify(payload));
    };

    const sendError = (statusCode: number, code: string, message: string) => {
      sendJson(statusCode, {
        success: false,
        error: { code, message },
        requestId: correlationId
      });
    };

    if (url.pathname === "/health") {
      sendJson(200, healthChecker.executeLiveness());
      return;
    }

    if (url.pathname === "/ready") {
      const ready = await healthChecker.executeReadiness();
      sendJson(ready.status === "DOWN" ? 503 : 200, ready);
      return;
    }

    // Direct access key verification
    const providedKey = req.headers["x-internal-service-key"] as string | undefined;
    if (!validateInternalServiceKey(providedKey, internalApiKey)) {
      sendError(403, "FORBIDDEN", "Direct service access prohibited; requests must route through API Gateway.");
      return;
    }

    const userId = req.headers["x-user-id"] as string | undefined;

    const parseBody = async (): Promise<any> => {
      return new Promise((resolve, reject) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          try {
            resolve(body ? JSON.parse(body) : {});
          } catch (err) {
            reject(err);
          }
        });
      });
    };

    // =========================================================================
    // 1. REQUEST DISCOVERY SCAN (POST /v1/scans)
    // =========================================================================
    if (req.method === "POST" && url.pathname === "/v1/scans") {
      if (!userId) {
        sendError(401, "UNAUTHORIZED", "Missing authenticated user context.");
        return;
      }

      try {
        const raw = await parseBody();
        const body = CreateScanRequestSchema.parse(raw);

        // 1. Consent and Source Capability Verification Gate (Fail-Closed)
        const eligibility = await eligibilityService.evaluateScanEligibility({
          userId,
          identifierId: body.identifierId,
          requestedSourceIds: body.sourceIds,
          correlationId
        });

        if (!eligibility.eligible) {
          sendError(422, "CONSENT_OR_ELIGIBILITY_REJECTED", eligibility.reason || "Eligibility check failed.");
          return;
        }

        const scanId = crypto.randomUUID();
        const fingerprint = eligibility.identifierFingerprint || crypto.createHash("sha256").update(body.identifierId).digest("hex");

        const scanRecord: Omit<DiscoveryScanRecord, "initiatedAt"> = {
          id: scanId,
          userId,
          identifierId: body.identifierId,
          identifierType: eligibility.identifierType || "PHONE_NUMBER",
          identifierFingerprint: fingerprint,
          status: ScanStatus.QUEUED,
          totalSources: eligibility.eligibleSources.length,
          completedSources: 0,
          candidatesFound: 0,
          correlationId
        };

        const sourceChecksData: Omit<SourceCheckRecord, "id">[] = eligibility.eligibleSources.map((source) => ({
          scanId,
          sourceId: source.id,
          status: SourceCheckStatus.QUEUED,
          attemptCount: 0,
          maxRetries: 3,
          diagnosticMetadata: { accessMethod: source.accessMethod, sourceSlug: source.slug }
        }));

        const scanRequestedOutbox: OutboxMessage = {
          id: crypto.randomUUID(),
          aggregateType: "Scan",
          aggregateId: scanId,
          eventType: EventTypes.SCAN_REQUESTED,
          eventVersion: "1.0.0",
          payload: {
            scanId,
            userId,
            identifierFingerprint: fingerprint,
            sourceIds: eligibility.eligibleSources.map((s) => s.id)
          },
          metadata: { correlationId, userId },
          status: "PENDING",
          retryCount: 0,
          createdAt: new Date().toISOString()
        };

        // Persist atomically: scan, source checks, and outbox messages
        let createdSourceChecks: SourceCheckRecord[] = [];
        if (dbPool) {
          await withTransaction(dbPool, async (client) => {
            await repos.scans.create(scanRecord, client);
            createdSourceChecks = await repos.sourceChecks.createMany(sourceChecksData, client);
            await repos.outbox.insert(scanRequestedOutbox, client);

            // Persist individual worker jobs to outbox for each source check
            for (const sc of createdSourceChecks) {
              const job: DiscoveryJob = {
                jobId: crypto.randomUUID(),
                scanId,
                sourceCheckId: sc.id,
                sourceId: sc.sourceId,
                identifierFingerprint: fingerprint,
                identifierType: scanRecord.identifierType,
                correlationId,
                attempt: 1,
                maxRetries: 3,
                createdAt: new Date().toISOString()
              };
              const jobOutboxMsg: OutboxMessage = {
                id: crypto.randomUUID(),
                aggregateType: "SourceCheck",
                aggregateId: sc.id,
                eventType: EventTypes.SOURCE_CHECK_DISPATCHED,
                eventVersion: "1.0.0",
                payload: job as unknown as Record<string, unknown>,
                metadata: { correlationId, userId, scanId, sourceId: sc.sourceId },
                status: "PENDING",
                retryCount: 0,
                createdAt: new Date().toISOString()
              };
              await repos.outbox.insert(jobOutboxMsg, client);
            }
          });
        } else {
          await repos.scans.create(scanRecord);
          createdSourceChecks = await repos.sourceChecks.createMany(sourceChecksData);
          await repos.outbox.insert(scanRequestedOutbox);

          for (const sc of createdSourceChecks) {
            const job: DiscoveryJob = {
              jobId: crypto.randomUUID(),
              scanId,
              sourceCheckId: sc.id,
              sourceId: sc.sourceId,
              identifierFingerprint: fingerprint,
              identifierType: scanRecord.identifierType,
              correlationId,
              attempt: 1,
              maxRetries: 3,
              createdAt: new Date().toISOString()
            };
            const jobOutboxMsg: OutboxMessage = {
              id: crypto.randomUUID(),
              aggregateType: "SourceCheck",
              aggregateId: sc.id,
              eventType: EventTypes.SOURCE_CHECK_DISPATCHED,
              eventVersion: "1.0.0",
              payload: job as unknown as Record<string, unknown>,
              metadata: { correlationId, userId, scanId, sourceId: sc.sourceId },
              status: "PENDING",
              retryCount: 0,
              createdAt: new Date().toISOString()
            };
            await repos.outbox.insert(jobOutboxMsg);
          }
        }

        logger.info("Discovery scan created and queued for worker execution", {
          correlationId,
          scanId,
          userId,
          totalSources: scanRecord.totalSources
        });

        sendJson(201, {
          success: true,
          data: {
            id: scanId,
            userId,
            identifierId: body.identifierId,
            identifierType: scanRecord.identifierType,
            status: scanRecord.status,
            totalSources: scanRecord.totalSources,
            completedSources: 0,
            candidatesFound: 0,
            sourceChecks: createdSourceChecks.map(sc => ({ id: sc.id, sourceId: sc.sourceId, status: sc.status })),
            createdAt: new Date().toISOString(),
            completedAt: null
          },
          requestId: correlationId
        });
        return;
      } catch (err: any) {
        logger.error("Failed to create discovery scan", { error: err.message, correlationId });
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid scan fields");
        return;
      }
    }

    // =========================================================================
    // 2. RETRIEVE SCAN STATUS / DETAILS (GET /v1/scans/:id)
    // =========================================================================
    if (req.method === "GET" && url.pathname.match(/^\/v1\/scans\/[^/]+$/)) {
      const scanId = url.pathname.split("/")[3];
      if (!scanId) {
        sendError(400, "BAD_REQUEST", "Missing scan ID.");
        return;
      }

      const scan = await repos.scans.findById(scanId);
      if (!scan) {
        sendError(404, "SCAN_NOT_FOUND", "Discovery scan not found.");
        return;
      }

      // If user header provided, enforce strict ownership check
      if (userId && scan.userId !== userId) {
        sendError(403, "FORBIDDEN", "Unauthorized access to discovery scan.");
        return;
      }

      sendJson(200, {
        success: true,
        data: {
          id: scan.id,
          userId: scan.userId,
          identifierId: scan.identifierId,
          identifierType: scan.identifierType,
          status: scan.status,
          totalSources: scan.totalSources,
          completedSources: scan.completedSources,
          candidatesFound: scan.candidatesFound,
          failureReason: scan.failureReason,
          cancellationReason: scan.cancellationReason,
          createdAt: scan.initiatedAt,
          startedAt: scan.startedAt,
          completedAt: scan.completedAt,
          cancelledAt: scan.cancelledAt
        },
        requestId: correlationId
      });
      return;
    }

    // =========================================================================
    // 3. RETRIEVE SCAN RESULTS (GET /v1/scans/:id/results)
    // =========================================================================
    if (req.method === "GET" && url.pathname.match(/^\/v1\/scans\/[^/]+\/results$/)) {
      const scanId = url.pathname.split("/")[3];
      const scan = await repos.scans.findById(scanId!);
      if (!scan) {
        sendError(404, "SCAN_NOT_FOUND", "Discovery scan not found.");
        return;
      }

      if (userId && scan.userId !== userId) {
        sendError(403, "FORBIDDEN", "Unauthorized access to scan results.");
        return;
      }

      const results = await repos.scanResults.findByScanId(scanId!);
      const mapped = results.map((r) => ({
        id: r.id,
        scanId: r.scanId,
        sourceId: r.sourceId,
        matchStatus: r.matchStatus,
        confidenceLevel: r.confidenceLevel,
        reviewStatus: r.reviewStatus,
        evidenceDigestSha256: r.evidenceSha256,
        observedUrl: r.observedUrl,
        rawSnippet: r.rawSnippet,
        firstDiscoveredAt: r.firstDiscoveredAt,
        lastCheckedAt: r.lastCheckedAt
      }));

      sendJson(200, {
        success: true,
        data: mapped,
        requestId: correlationId
      });
      return;
    }

    if (req.method === "GET" && url.pathname.match(/^\/v1\/scans\/[^/]+\/checks$/)) {
      const scanId = url.pathname.split("/")[3];
      const scan = await repos.scans.findById(scanId!);
      if (!scan) {
        sendError(404, "SCAN_NOT_FOUND", "Discovery scan not found.");
        return;
      }
      if (userId && scan.userId !== userId) {
        sendError(403, "FORBIDDEN", "Unauthorized access to scan checks.");
        return;
      }
      const checks = await repos.sourceChecks.findByScanId(scanId!);
      sendJson(200, {
        success: true,
        data: checks,
        requestId: correlationId
      });
      return;
    }

    // =========================================================================
    // 4. CANCEL AN ACTIVE SCAN (POST /v1/scans/:id/cancel)
    // =========================================================================
    if (req.method === "POST" && url.pathname.match(/^\/v1\/scans\/[^/]+\/cancel$/)) {
      if (!userId) {
        sendError(401, "UNAUTHORIZED", "Missing authenticated user context.");
        return;
      }

      const scanId = url.pathname.split("/")[3];
      const scan = await repos.scans.findById(scanId!);
      if (!scan) {
        sendError(404, "SCAN_NOT_FOUND", "Discovery scan not found.");
        return;
      }

      if (scan.userId !== userId) {
        sendError(403, "FORBIDDEN", "Unauthorized access to scan.");
        return;
      }

      // Check state machine transition validity
      if (ScanStateMachine.isTerminal(scan.status)) {
        sendError(409, "INVALID_STATE", `Cannot cancel scan in terminal state '${scan.status}'.`);
        return;
      }

      try {
        const raw = await parseBody();
        const body = CancelScanRequestSchema.parse(raw);
        const cancellationReason = body.reason || "User requested cancellation";
        const now = new Date().toISOString();

        // 1. Mark scan as CANCELLED
        const updated = await repos.scans.updateStatus(scanId!, ScanStatus.CANCELLED, {
          cancelledAt: now,
          cancellationReason
        });

        // 2. Cascade cancellation to all pending source checks
        await repos.sourceChecks.cancelPendingForScan(scanId!);

        // 3. Record outbox event for cancellation
        const outboxCancel = createOutboxMessage(
          "scan",
          scanId!,
          EventTypes.SCAN_CANCELLED,
          { scanId: scanId!, userId, cancellationReason, cancelledAt: now },
          correlationId
        );
        await repos.outbox.insert(outboxCancel);

        logger.info("Discovery scan cancelled by user", {
          correlationId,
          scanId,
          userId,
          reason: cancellationReason
        });

        sendJson(200, {
          success: true,
          data: updated,
          requestId: correlationId
        });
        return;
      } catch (err: any) {
        sendError(400, "BAD_REQUEST", err.message || "Failed to cancel scan");
        return;
      }
    }

    // =========================================================================
    // 5. RETRIEVE SCAN HISTORY FOR AUTHENTICATED USER (GET /v1/scans)
    // =========================================================================
    if (req.method === "GET" && url.pathname === "/v1/scans") {
      if (!userId) {
        sendError(401, "UNAUTHORIZED", "Missing authenticated user context.");
        return;
      }

      const limit = Number(url.searchParams.get("limit") || 20);
      const offset = Number(url.searchParams.get("offset") || 0);

      const history = await repos.scans.findByUserId(userId, { limit, offset });
      sendJson(200, {
        success: true,
        data: history.scans,
        pagination: {
          total: history.total,
          limit,
          offset
        },
        requestId: correlationId
      });
      return;
    }

    // =========================================================================
    // 6. RECORD DISCOVERY SCAN RESULT (POST /v1/scans/:id/results - Worker Ingress)
    // =========================================================================
    if (req.method === "POST" && url.pathname.match(/^\/v1\/scans\/[^/]+\/results$/)) {
      const scanId = url.pathname.split("/")[3];
      const scan = await repos.scans.findById(scanId!);
      if (!scan) {
        sendError(404, "SCAN_NOT_FOUND", "Discovery scan not found.");
        return;
      }

      // Terminal scan protection: reject results for scans in terminal states
      if (ScanStateMachine.isTerminal(scan.status)) {
        sendError(409, "INVALID_STATE", `Cannot ingest results for a scan in terminal state '${scan.status}'.`);
        return;
      }

      try {
        const raw = await parseBody();
        const body = IngestScanResultSchema.parse(raw);

        // Idempotency check: deduplicate duplicate worker submissions
        const existingResult = await repos.scanResults.findBySourceCheckId(body.sourceCheckId);
        if (existingResult) {
          logger.warn("Duplicate scan result ingestion attempt suppressed (idempotent)", {
            correlationId,
            scanId,
            sourceCheckId: body.sourceCheckId
          });
          sendJson(200, {
            success: true,
            data: existingResult,
            message: "Result already ingested",
            requestId: correlationId
          });
          return;
        }

        const resultRecord = await repos.scanResults.create({
          sourceCheckId: body.sourceCheckId,
          scanId: scanId!,
          sourceId: body.sourceId,
          identifierFingerprint: scan.identifierFingerprint,
          matchStatus: body.matchStatus,
          confidenceLevel: body.confidenceLevel,
          reviewStatus: DiscoveryReviewStatus.PENDING_REVIEW,
          evidenceS3Key: `evidence/scans/${scanId}/${body.sourceId}.json`,
          evidenceSha256: body.evidenceSha256,
          observedUrl: body.observedUrl,
          rawSnippet: body.rawSnippet || null
        });

        // Increment candidate count if positive match candidate and deliver to Case Management
        let newCandidatesCount = scan.candidatesFound;
        if (
          body.matchStatus === DiscoveryMatchStatus.MATCH_CANDIDATE ||
          body.matchStatus === DiscoveryMatchStatus.MATCH_CONFIRMED
        ) {
          newCandidatesCount += 1;
          await defaultCaseClient.deliverFinding({
            scanId: scanId!,
            sourceCheckId: body.sourceCheckId,
            userId: scan.userId,
            identifierFingerprint: scan.identifierFingerprint,
            maskedIdentifier: `***${scan.identifierFingerprint.slice(-4)}`,
            sourceId: body.sourceId,
            sourceName: "Verified Source",
            sourceUrl: body.observedUrl || `https://source.example.in/listing/${body.sourceId}`,
            matchStatus: body.matchStatus,
            confidenceLevel: body.confidenceLevel,
            evidenceSha256: body.evidenceSha256,
            evidenceData: body.rawSnippet || undefined,
            observedUrl: body.observedUrl,
            rawSnippet: body.rawSnippet,
            correlationId
          });
        }

        // Map matchStatus to terminal SourceCheckStatus
        let checkStatus: SourceCheckStatus;
        if (body.matchStatus === DiscoveryMatchStatus.SOURCE_UNAVAILABLE) {
          checkStatus = SourceCheckStatus.SOURCE_UNAVAILABLE;
        } else if (body.matchStatus === DiscoveryMatchStatus.SOURCE_RESTRICTED) {
          checkStatus = SourceCheckStatus.SOURCE_RESTRICTED;
        } else if (
          body.matchStatus === DiscoveryMatchStatus.EXECUTION_FAILED ||
          body.matchStatus === DiscoveryMatchStatus.UNABLE_TO_VERIFY
        ) {
          checkStatus = SourceCheckStatus.FAILED;
        } else {
          checkStatus = SourceCheckStatus.COMPLETED;
        }

        // Update the source check status
        await repos.sourceChecks.updateStatus(body.sourceCheckId, checkStatus, {
          completedAt: new Date().toISOString()
        });

        // Update scan counts
        await repos.scans.updateStatus(scanId!, scan.status, {
          candidatesFound: newCandidatesCount,
          completedSources: scan.completedSources + 1
        });

        // Execute scan reconciliation based on all source checks
        await scanReconciler.reconcile(scanId!, correlationId);

        logger.info("Recorded discovery scan result from worker", {
          correlationId,
          scanId,
          sourceId: body.sourceId,
          matchStatus: resultRecord.matchStatus
        });

        sendJson(201, {
          success: true,
          data: resultRecord,
          requestId: correlationId
        });
        return;
      } catch (err: any) {
        sendError(400, "BAD_REQUEST", err.message || "Failed to record scan result");
        return;
      }
    }

    // =========================================================================
    // 7. INTERNAL OUTBOX INSPECTION & DISPATCH (GET / POST /internal/outbox)
    // =========================================================================
    if (req.method === "GET" && url.pathname === "/internal/outbox/pending") {
      const pending = await repos.outbox.fetchPending(50);
      sendJson(200, {
        success: true,
        data: pending,
        requestId: correlationId
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/internal/outbox/dispatch") {
      const result = await dispatcher.dispatchPendingBatch();
      sendJson(200, {
        success: true,
        data: result,
        requestId: correlationId
      });
      return;
    }

    // =========================================================================
    // 8. WORKER JOB EXECUTION LEASE & IDEMPOTENCY (POST /v1/scans/:id/jobs/:jobId/claim)
    // =========================================================================
    if (req.method === "POST" && url.pathname.match(/^\/v1\/scans\/[^/]+\/jobs\/[^/]+\/claim$/)) {
      const parts = url.pathname.split("/");
      const scanId = parts[3]!;
      const jobId = parts[5]!;

      try {
        const raw = await parseBody();
        const { sourceCheckId, workerId, attempt, leaseDurationMs } = raw as any;
        if (!sourceCheckId || !workerId) {
          sendError(400, "BAD_REQUEST", "Missing required fields: sourceCheckId, workerId");
          return;
        }

        const claimResult = await repos.workerExecutions.claimJob({
          jobId,
          sourceCheckId,
          scanId,
          workerId,
          attempt: Number(attempt) || 1,
          leaseDurationMs: leaseDurationMs ? Number(leaseDurationMs) : undefined
        });

        sendJson(200, {
          success: true,
          data: claimResult,
          requestId: correlationId
        });
        return;
      } catch (err: any) {
        sendError(500, "INTERNAL_ERROR", err.message || "Failed to claim job execution");
        return;
      }
    }

    // =========================================================================
    // 9. WORKER JOB DISPOSITION UPDATE (POST /v1/scans/:id/jobs/:jobId/disposition)
    // =========================================================================
    if (req.method === "POST" && url.pathname.match(/^\/v1\/scans\/[^/]+\/jobs\/[^/]+\/disposition$/)) {
      const parts = url.pathname.split("/");
      const jobId = parts[5]!;

      try {
        const raw = await parseBody();
        const { status, lastError } = raw as any;
        if (!status) {
          sendError(400, "BAD_REQUEST", "Missing status field");
          return;
        }

        const updated = await repos.workerExecutions.updateDisposition(
          jobId,
          status as WorkerExecutionStatus,
          lastError
        );

        sendJson(200, {
          success: true,
          data: updated,
          requestId: correlationId
        });
        return;
      } catch (err: any) {
        sendError(500, "INTERNAL_ERROR", err.message || "Failed to update job disposition");
        return;
      }
    }

    // =========================================================================
    // 10. CONSENT WITHDRAWAL WEBHOOK / EVENT INGRESS (POST /v1/discovery/events/consent-withdrawn)
    // =========================================================================
    if (req.method === "POST" && url.pathname === "/v1/discovery/events/consent-withdrawn") {
      try {
        const raw = await parseBody();
        const parsed = ConsentWithdrawnPayloadSchema.parse(raw);
        const cancelledCount = await handleConsentWithdrawn(parsed, correlationId);

        sendJson(200, {
          success: true,
          cancelledScansCount: cancelledCount,
          requestId: correlationId
        });
        return;
      } catch (err: any) {
        sendError(400, "BAD_REQUEST", err.message || "Invalid consent withdrawal payload");
        return;
      }
    }

    sendError(404, "NOT_FOUND", "Endpoint not found");
  });

  const close = async () => {
    await dispatcher.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (dbPool) {
      await closeDatabasePool(dbPool);
    }
  };

  return {
    server,
    healthChecker,
    dbPool,
    repos,
    migrator,
    eventBus,
    eligibilityService,
    scanReconciler,
    dispatcher,
    close
  };
}

if (require.main === module) {
  const env = validateEnv(BaseEnvSchema);
  const logger = createLogger("discovery-service", env.LOG_LEVEL);
  const { server } = createDiscoveryServer();
  const PORT = 4004;

  server.listen(PORT, () => {
    logger.info(`NIJAKAVACH Discovery & Scan Service listening on port ${PORT}`);
  });

  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  process.on("SIGINT", () => server.close(() => process.exit(0)));
}
