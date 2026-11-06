import * as http from "node:http";
import { Pool } from "pg";
import { validateEnv, BaseEnvSchema } from "@nijakavach/config";
import { createLogger } from "@nijakavach/logger";
import { HealthChecker, generateCorrelationId } from "@nijakavach/observability";
import { validateInternalServiceKey } from "@nijakavach/security";
import {
  ExposureLifecycleState,
  DiscoveryMatchStatus
} from "@nijakavach/shared-types";
import {
  IngestFindingRequestSchema,
  ReviewCaseRequestSchema,
  ConfirmCaseRequestSchema,
  DismissCaseRequestSchema,
  ListCasesQuerySchema
} from "@nijakavach/contracts";

import {
  CaseRepositoryBundle,
  ExposureCaseRecord,
  ExposureObservationRecord,
  EvidenceSnapshotRecord
} from "./repositories/interfaces";
import { createMemoryRepositoryBundle } from "./repositories/memory-repositories";
import { createPostgresRepositoryBundle } from "./repositories/postgres-repositories";
import {
  createDatabasePool,
  checkDatabaseHealth,
  closeDatabasePool
} from "./db/pool";
import { CaseManagementMigrator } from "./db/migrator";
import {
  CaseStateMachine,
  normalizeCaseState
} from "./services/case-state-machine";
import {
  IEvidenceStorageProvider,
  EvidenceStorageUnavailableError
} from "./storage/interface";
import { MemoryEvidenceStorageProvider } from "./storage/memory-storage";
import { S3EvidenceStorageProvider } from "./storage/s3-storage";
import {
  IAuditClient,
  HttpAuditClient,
  MemoryAuditClient
} from "./services/audit-client";

export interface CaseManagementOptions {
  port?: number;
  internalApiKey?: string;
  dbPool?: Pool;
  usePostgres?: boolean;
  repositories?: CaseRepositoryBundle;
  storageProvider?: IEvidenceStorageProvider;
  auditClient?: IAuditClient;
}

export function createCaseManagementServer(options?: CaseManagementOptions): {
  server: http.Server;
  healthChecker: HealthChecker;
  dbPool?: Pool;
  repos: CaseRepositoryBundle;
  storageProvider: IEvidenceStorageProvider;
  auditClient: IAuditClient;
  migrator?: CaseManagementMigrator;
  close: () => Promise<void>;
} {
  const env = validateEnv(BaseEnvSchema);
  const internalApiKey = options?.internalApiKey || env.INTERNAL_SERVICE_API_KEY;
  const logger = createLogger("case-management-service", env.LOG_LEVEL);
  const healthChecker = new HealthChecker("case-management-service");

  let dbPool: Pool | undefined = options?.dbPool;
  let migrator: CaseManagementMigrator | undefined;
  let repos: CaseRepositoryBundle;

  const isProduction = process.env.NODE_ENV === "production";
  const shouldTryPostgres =
    options?.usePostgres ?? (process.env.USE_POSTGRES === "true" || isProduction);

  if (options?.repositories) {
    repos = options.repositories;
  } else if (shouldTryPostgres) {
    try {
      if (!dbPool) {
        dbPool = createDatabasePool();
      }
      migrator = new CaseManagementMigrator(dbPool);
      repos = createPostgresRepositoryBundle(dbPool);
    } catch (err: any) {
      if (isProduction) {
        logger.error("FATAL: Failed to initialize PostgreSQL pool for case-management in production", {
          error: err.message
        });
        throw err;
      }
      logger.warn("PostgreSQL unavailable; falling back to in-memory repositories in non-production", {
        error: err.message
      });
      repos = createMemoryRepositoryBundle();
    }
  } else {
    repos = createMemoryRepositoryBundle();
  }

  // Storage provider selection
  const storageProvider: IEvidenceStorageProvider =
    options?.storageProvider ||
    (isProduction
      ? new S3EvidenceStorageProvider()
      : new MemoryEvidenceStorageProvider());

  // Audit client selection
  const auditClient: IAuditClient =
    options?.auditClient ||
    (isProduction
      ? new HttpAuditClient(process.env.AUDIT_SERVICE_URL, internalApiKey)
      : new MemoryAuditClient());

  // Health Component Checks
  if (dbPool) {
    healthChecker.registerComponentCheck("cases_db_pool", async () => {
      const health = await checkDatabaseHealth(dbPool!);
      return {
        status: health.isHealthy ? "UP" : "DOWN",
        message: health.isHealthy ? `Latency: ${health.latencyMs}ms` : health.error || "Connection failed"
      };
    });
  } else {
    healthChecker.registerComponentCheck("cases_memory_repo", async () => ({
      status: "UP",
      message: "In-memory case store active (non-production)"
    }));
  }

  healthChecker.registerComponentCheck("evidence_storage", async () => {
    const isAvail = await storageProvider.isAvailable();
    return {
      status: isAvail ? "UP" : "DOWN",
      message: isAvail ? "Evidence store available" : "Storage provider offline or unconfigured"
    };
  });

  const server = http.createServer(async (req, res) => {
    const correlationId = (req.headers["x-correlation-id"] as string) || generateCorrelationId();
    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Correlation-Id", correlationId);

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    const sendJson = (statusCode: number, payload: unknown) => {
      res.writeHead(statusCode);
      res.end(JSON.stringify(payload));
    };

    const sendError = (statusCode: number, code: string, message: string, details?: unknown) => {
      sendJson(statusCode, {
        success: false,
        error: { code, message, details },
        requestId: correlationId
      });
    };

    const parseBody = async (): Promise<any> => {
      return new Promise((resolve, reject) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
          if (body.length > 2 * 1024 * 1024) {
            reject(new Error("Request body exceeds limit (2MB)"));
          }
        });
        req.on("end", () => {
          if (!body) {
            resolve({});
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(new Error("Invalid JSON in request body"));
          }
        });
        req.on("error", (err) => reject(err));
      });
    };

    // -------------------------------------------------------------------------
    // Health & Readiness Probes
    // -------------------------------------------------------------------------
    if (url.pathname === "/health") {
      sendJson(200, healthChecker.executeLiveness());
      return;
    }

    if (url.pathname === "/ready") {
      const ready = await healthChecker.executeReadiness();
      sendJson(ready.status === "DOWN" ? 503 : 200, ready);
      return;
    }

    // -------------------------------------------------------------------------
    // Security & Authentication Gate
    // -------------------------------------------------------------------------
    const providedKey = req.headers["x-internal-service-key"] as string | undefined;
    const isInternalCall = validateInternalServiceKey(providedKey, internalApiKey);

    if (!isInternalCall) {
      sendError(
        403,
        "FORBIDDEN",
        "Direct service access prohibited; requests must route through API Gateway."
      );
      return;
    }

    // =========================================================================
    // 1. INGEST DISCOVERY FINDING (POST /v1/cases/ingest - Internal Service Only)
    // =========================================================================
    if (req.method === "POST" && url.pathname === "/v1/cases/ingest") {
      try {
        const rawBody = await parseBody();
        const payload = IngestFindingRequestSchema.parse(rawBody);

        // Eligibility Gate: Strictly reject non-exposure outcomes
        const eligibleStatuses = [
          DiscoveryMatchStatus.MATCH_CANDIDATE,
          DiscoveryMatchStatus.MATCH_CONFIRMED
        ];
        if (!eligibleStatuses.includes(payload.matchStatus as any)) {
          sendError(
            422,
            "INELIGIBLE_MATCH_STATUS",
            `Discovery match status '${payload.matchStatus}' is not eligible for case creation. Only positive match candidates may be ingested.`
          );
          return;
        }

        // Idempotency: Deduplicate identical source check findings
        const existingObs = await repos.observations.findBySourceCheckId(payload.sourceCheckId);
        if (existingObs) {
          const existingCase = await repos.cases.findById(existingObs.caseId);
          logger.info("Duplicate finding ingestion suppressed (idempotent)", {
            correlationId,
            sourceCheckId: payload.sourceCheckId,
            caseId: existingObs.caseId
          });
          sendJson(200, {
            success: true,
            data: {
              case: existingCase,
              observation: existingObs,
              isDuplicate: true
            },
            message: "Finding already ingested for this source check",
            requestId: correlationId
          });
          return;
        }

        // Check if case already exists for (userId, sourceId, identifierFingerprint)
        let caseRecord = await repos.cases.findByUserAndSourceFingerprint(
          payload.userId,
          payload.sourceId,
          payload.identifierFingerprint
        );

        let isNewCase = false;
        let createdObservation: ExposureObservationRecord;
        let createdEvidence: EvidenceSnapshotRecord | null = null;

        // Execute in atomic transaction when supported
        const executeIngestion = async (bundle: CaseRepositoryBundle) => {
          if (!caseRecord) {
            isNewCase = true;
            caseRecord = await bundle.cases.create({
              userId: payload.userId,
              identifierId: payload.identifierId,
              identifierFingerprint: payload.identifierFingerprint,
              maskedIdentifier: payload.maskedIdentifier,
              sourceId: payload.sourceId,
              sourceName: payload.sourceName,
              sourceUrl: payload.sourceUrl,
              state: ExposureLifecycleState.NEEDS_REVIEW
            });

            // Initial status history
            await bundle.history.record({
              caseId: caseRecord.id,
              fromState: "NONE",
              toState: ExposureLifecycleState.NEEDS_REVIEW,
              reason: "Discovery scan identified match candidate",
              actorType: "SYSTEM_WORKER",
              actorId: "discovery-engine",
              correlationId
            });
          } else {
            // Touch last observed on existing case
            await bundle.cases.touchLastObserved(caseRecord.id);
          }

          // Generate storage key and store evidence if provided
          const storageKey =
            payload.evidenceStorageKey ||
            `evidence/cases/${caseRecord.id}/${payload.sourceCheckId}.json`;

          if (payload.evidenceData) {
            await storageProvider.store({
              storageKey,
              data: payload.evidenceData,
              contentType: payload.contentType,
              expectedSha256: payload.evidenceSha256
            });
          }

          // Create point-in-time observation
          createdObservation = await bundle.observations.create({
            caseId: caseRecord.id,
            scanId: payload.scanId,
            sourceCheckId: payload.sourceCheckId,
            sourceId: payload.sourceId,
            matchStatus: payload.matchStatus,
            confidenceLevel: payload.confidenceLevel,
            evidenceReference: storageKey,
            evidenceDigestSha256: payload.evidenceSha256,
            observedUrl: payload.observedUrl || payload.sourceUrl,
            rawSnippet: payload.rawSnippet,
            safeMetadata: payload.safeMetadata || {},
            correlationId
          });

          // Create evidence snapshot record
          createdEvidence = await bundle.evidence.create({
            caseId: caseRecord.id,
            observationId: createdObservation.id,
            s3StorageKey: storageKey,
            contentHashSha256: payload.evidenceSha256,
            mimeType: payload.contentType || "application/json",
            byteSize: payload.evidenceData ? Buffer.byteLength(payload.evidenceData) : 0,
            accessClassification: "CONFIDENTIAL_PII"
          });
        };

        if (repos.withTransaction) {
          await repos.withTransaction(executeIngestion);
        } else {
          await executeIngestion(repos);
        }

        // Record audit logs
        if (isNewCase) {
          await auditClient.recordEvent({
            actorType: "SYSTEM_WORKER",
            actorId: "discovery-engine",
            action: "CASE_CREATED",
            entityId: caseRecord!.id,
            correlationId,
            payloadDigestSha256: payload.evidenceSha256,
            metadata: { sourceId: payload.sourceId, scanId: payload.scanId }
          });
        }

        await auditClient.recordEvent({
          actorType: "SYSTEM_WORKER",
          actorId: "discovery-engine",
          action: "OBSERVATION_INGESTED",
          entityId: caseRecord!.id,
          correlationId,
          payloadDigestSha256: payload.evidenceSha256,
          metadata: { observationId: createdObservation!.id, sourceCheckId: payload.sourceCheckId }
        });

        logger.info(isNewCase ? "New exposure case created from discovery" : "Added observation to existing case", {
          correlationId,
          caseId: caseRecord!.id,
          sourceId: payload.sourceId,
          isNewCase
        });

        sendJson(201, {
          success: true,
          data: {
            case: caseRecord,
            observation: createdObservation!,
            evidence: createdEvidence,
            isNewCase
          },
          requestId: correlationId
        });
        return;
      } catch (err: any) {
        logger.error("Failed to ingest discovery finding", { error: err.message, correlationId });
        sendError(400, "INGESTION_FAILED", err.message || "Failed to ingest discovery finding");
        return;
      }
    }

    // =========================================================================
    // User Identity Verification Gate (Required for all subsequent endpoints)
    // =========================================================================
    const userId = req.headers["x-user-id"] as string | undefined;
    if (!userId) {
      sendError(401, "UNAUTHORIZED", "Missing authenticated user context.");
      return;
    }

    // =========================================================================
    // 2. LIST CASES (GET /v1/cases)
    // =========================================================================
    if (req.method === "GET" && url.pathname === "/v1/cases") {
      try {
        const queryParams = {
          limit: url.searchParams.get("limit") || "20",
          offset: url.searchParams.get("offset") || "0",
          status: url.searchParams.get("status") || undefined
        };
        const query = ListCasesQuerySchema.parse(queryParams);

        const result = await repos.cases.listByUser({
          userId,
          status: query.status,
          limit: query.limit,
          offset: query.offset
        });

        sendJson(200, {
          success: true,
          data: result.cases,
          pagination: {
            total: result.total,
            limit: query.limit,
            offset: query.offset
          },
          requestId: correlationId
        });
        return;
      } catch (err: any) {
        sendError(400, "BAD_REQUEST", err.message || "Invalid list query parameters");
        return;
      }
    }

    // =========================================================================
    // 3. GET CASE DETAILS (GET /v1/cases/:id)
    // =========================================================================
    if (
      req.method === "GET" &&
      url.pathname.match(/^\/v1\/cases\/[a-f0-9-]+$/) &&
      !url.pathname.includes("/evidence")
    ) {
      const caseId = url.pathname.split("/")[3];
      const caseItem = await repos.cases.findById(caseId!);

      if (!caseItem) {
        sendError(404, "CASE_NOT_FOUND", "Exposure case not found.");
        return;
      }

      // Ownership enforcement (IDOR protection)
      if (caseItem.userId !== userId) {
        sendError(403, "FORBIDDEN", "Unauthorized access to case record.");
        return;
      }

      // Load associated observations and safe evidence metadata
      const observations = await repos.observations.listByCaseId(caseId!);
      const evidenceList = await repos.evidence.listByCaseId(caseId!);
      const history = await repos.history.listByCaseId(caseId!);

      sendJson(200, {
        success: true,
        data: {
          ...caseItem,
          observations,
          evidenceList: evidenceList.map((e) => ({
            id: e.id,
            caseId: e.caseId,
            observationId: e.observationId,
            storageKey: e.s3StorageKey,
            contentHashSha256: e.contentHashSha256,
            mimeType: e.mimeType,
            byteSize: e.byteSize,
            capturedAt: e.capturedAt,
            accessClassification: e.accessClassification,
            retentionUntil: e.retentionUntil
          })),
          history
        },
        requestId: correlationId
      });
      return;
    }

    // =========================================================================
    // 4. REVIEW CASE (POST /v1/cases/:id/review)
    // =========================================================================
    if (req.method === "POST" && url.pathname.match(/^\/v1\/cases\/[a-f0-9-]+\/review$/)) {
      const caseId = url.pathname.split("/")[3];
      const caseItem = await repos.cases.findById(caseId!);

      if (!caseItem) {
        sendError(404, "CASE_NOT_FOUND", "Exposure case not found.");
        return;
      }

      if (caseItem.userId !== userId) {
        sendError(403, "FORBIDDEN", "Unauthorized access to case record.");
        return;
      }

      try {
        const rawBody = await parseBody();
        const body = ReviewCaseRequestSchema.parse(rawBody);

        const targetState = CaseStateMachine.mapReviewOutcomeToState(body.reviewOutcome);

        // Validate state machine transition
        try {
          CaseStateMachine.validateTransition(caseItem.state, targetState);
        } catch (err: any) {
          sendError(409, "INVALID_STATE_TRANSITION", err.message);
          return;
        }

        const isIdempotent = normalizeCaseState(caseItem.state) === normalizeCaseState(targetState);

        let updatedCase: ExposureCaseRecord | null = caseItem;

        if (!isIdempotent) {
          const now = new Date().toISOString();
          updatedCase = await repos.cases.updateState(caseId!, targetState, {
            reason: body.reason || `User marked case as ${body.reviewOutcome}`,
            reviewedBy: userId,
            reviewedAt: now
          });

          await repos.history.record({
            caseId: caseId!,
            fromState: caseItem.state,
            toState: targetState,
            reason: body.reason || `User review: ${body.reviewOutcome}`,
            actorType: "USER",
            actorId: userId,
            correlationId
          });

          await auditClient.recordEvent({
            actorType: "USER",
            actorId: userId,
            action: "CASE_REVIEWED",
            entityId: caseId!,
            correlationId,
            metadata: {
              previousState: caseItem.state,
              newState: targetState,
              outcome: body.reviewOutcome
            }
          });

          logger.info("Case review status updated by user", {
            correlationId,
            caseId,
            userId,
            outcome: body.reviewOutcome,
            targetState
          });
        }

        sendJson(200, {
          success: true,
          data: updatedCase,
          isIdempotent,
          requestId: correlationId
        });
        return;
      } catch (err: any) {
        sendError(400, "BAD_REQUEST", err.message || "Failed to process case review");
        return;
      }
    }

    // =========================================================================
    // 5. RETRIEVE EVIDENCE OBJECT (GET /v1/cases/:id/evidence/:evidenceId)
    // =========================================================================
    if (
      req.method === "GET" &&
      url.pathname.match(/^\/v1\/cases\/[a-f0-9-]+\/evidence\/[a-f0-9-]+$/)
    ) {
      const parts = url.pathname.split("/");
      const caseId = parts[3];
      const evidenceId = parts[5];

      const caseItem = await repos.cases.findById(caseId!);
      if (!caseItem) {
        sendError(404, "CASE_NOT_FOUND", "Exposure case not found.");
        return;
      }

      if (caseItem.userId !== userId) {
        sendError(403, "FORBIDDEN", "Unauthorized access to case evidence.");
        return;
      }

      const evidence = await repos.evidence.findById(evidenceId!);
      if (!evidence || evidence.caseId !== caseId) {
        sendError(404, "EVIDENCE_NOT_FOUND", "Evidence record not found for this case.");
        return;
      }

      try {
        const isStorageAvail = await storageProvider.isAvailable();
        if (!isStorageAvail) {
          sendError(
            503,
            "STORAGE_UNAVAILABLE",
            "Evidence storage provider is currently unavailable. Raw evidence payload cannot be retrieved."
          );
          return;
        }

        const storedObj = await storageProvider.retrieve(evidence.s3StorageKey);
        if (!storedObj) {
          sendError(
            404,
            "STORAGE_OBJECT_NOT_FOUND",
            "Evidence payload is missing or unindexed in object store."
          );
          return;
        }

        // Cryptographic integrity check
        const isValid = await storageProvider.verifyIntegrity(
          evidence.s3StorageKey,
          evidence.contentHashSha256
        );

        if (!isValid) {
          logger.error("Evidence integrity verification failed!", {
            correlationId,
            caseId,
            evidenceId,
            expectedSha256: evidence.contentHashSha256
          });
          sendError(
            500,
            "EVIDENCE_INTEGRITY_COMPROMISED",
            "Stored evidence digest does not match the registered cryptographic SHA-256 fingerprint."
          );
          return;
        }

        await auditClient.recordEvent({
          actorType: "USER",
          actorId: userId,
          action: "EVIDENCE_ACCESSED",
          entityId: caseId!,
          correlationId,
          payloadDigestSha256: evidence.contentHashSha256,
          metadata: { evidenceId }
        });

        res.writeHead(200, {
          "Content-Type": evidence.mimeType || "application/json",
          "Content-Length": storedObj.byteSize,
          "X-Evidence-Sha256": evidence.contentHashSha256,
          "Cache-Control": "no-store, no-cache, must-revalidate, private",
          "Pragma": "no-cache"
        });
        res.end(storedObj.data);
        return;
      } catch (err: any) {
        if (err instanceof EvidenceStorageUnavailableError) {
          sendError(503, "STORAGE_UNAVAILABLE", err.message);
          return;
        }
        sendError(500, "INTERNAL_ERROR", err.message || "Failed to retrieve evidence object");
        return;
      }
    }

    // =========================================================================
    // 6. BACKWARD-COMPATIBLE LEGACY ROUTES (/confirm & /dismiss)
    // =========================================================================
    if (req.method === "POST" && url.pathname.match(/^\/v1\/cases\/[a-f0-9-]+\/confirm$/)) {
      const caseId = url.pathname.split("/")[3];
      const caseItem = await repos.cases.findById(caseId!);
      if (!caseItem) {
        sendError(404, "CASE_NOT_FOUND", "Exposure case not found.");
        return;
      }
      if (caseItem.userId !== userId) {
        sendError(403, "FORBIDDEN", "Unauthorized access to case record.");
        return;
      }

      const targetState = ExposureLifecycleState.CONFIRMED;
      try {
        CaseStateMachine.validateTransition(caseItem.state, targetState);
      } catch (err: any) {
        sendError(409, "INVALID_STATE_TRANSITION", err.message);
        return;
      }

      const raw = await parseBody().catch(() => ({}));
      const body = ConfirmCaseRequestSchema.parse(raw);
      const updated = await repos.cases.updateState(caseId!, targetState, {
        reason: body.confirmationNotes || "User confirmed match candidate",
        reviewedBy: userId,
        reviewedAt: new Date().toISOString()
      });

      await repos.history.record({
        caseId: caseId!,
        fromState: caseItem.state,
        toState: targetState,
        reason: body.confirmationNotes || "User confirmed match",
        actorType: "USER",
        actorId: userId,
        correlationId
      });

      sendJson(200, { success: true, data: updated, requestId: correlationId });
      return;
    }

    if (req.method === "POST" && url.pathname.match(/^\/v1\/cases\/[a-f0-9-]+\/dismiss$/)) {
      const caseId = url.pathname.split("/")[3];
      const caseItem = await repos.cases.findById(caseId!);
      if (!caseItem) {
        sendError(404, "CASE_NOT_FOUND", "Exposure case not found.");
        return;
      }
      if (caseItem.userId !== userId) {
        sendError(403, "FORBIDDEN", "Unauthorized access to case record.");
        return;
      }

      const targetState = ExposureLifecycleState.DISMISSED_AS_FALSE_POSITIVE;
      try {
        CaseStateMachine.validateTransition(caseItem.state, targetState);
      } catch (err: any) {
        sendError(409, "INVALID_STATE_TRANSITION", err.message);
        return;
      }

      const raw = await parseBody().catch(() => ({}));
      const body = DismissCaseRequestSchema.parse(raw);
      const updated = await repos.cases.updateState(caseId!, targetState, {
        reason: body.reason,
        reviewedBy: userId,
        reviewedAt: new Date().toISOString()
      });

      await repos.history.record({
        caseId: caseId!,
        fromState: caseItem.state,
        toState: targetState,
        reason: body.reason,
        actorType: "USER",
        actorId: userId,
        correlationId
      });

      sendJson(200, { success: true, data: updated, requestId: correlationId });
      return;
    }

    sendError(404, "NOT_FOUND", "Endpoint not found");
  });

  const close = async () => {
    return new Promise<void>((resolve) => {
      server.close(() => {
        if (dbPool) {
          closeDatabasePool(dbPool).finally(() => resolve());
        } else {
          resolve();
        }
      });
    });
  };

  return {
    server,
    healthChecker,
    dbPool,
    repos,
    storageProvider,
    auditClient,
    migrator,
    close
  };
}

if (require.main === module) {
  const env = validateEnv(BaseEnvSchema);
  const logger = createLogger("case-management-service", env.LOG_LEVEL);
  const { server } = createCaseManagementServer();
  const PORT = 4005;

  server.listen(PORT, () => {
    logger.info(`NIJAKAVACH Case Management Service listening on port ${PORT}`);
  });

  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  process.on("SIGINT", () => server.close(() => process.exit(0)));
}
