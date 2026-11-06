import * as http from "node:http";
import * as crypto from "node:crypto";
import { Pool } from "pg";
import { validateEnv, BaseEnvSchema } from "@nijakavach/config";
import { createLogger } from "@nijakavach/logger";
import { HealthChecker, generateCorrelationId } from "@nijakavach/observability";
import {
  UpdateProfileRequestSchema,
  RegisterIdentifierRequestSchema,
  VerifyIdentifierRequestSchema,
  GrantConsentRequestSchema,
  WithdrawConsentRequestSchema,
  CreateAuthorisationRequestSchema,
  RevokeAuthorisationRequestSchema,
  CreateDeletionRequestSchema,
  createSuccessResponse,
  createErrorResponse
} from "@nijakavach/contracts";
import {
  normalizeE164Phone,
  generateHmacFingerprint,
  encryptAes256Gcm,
  maskPhoneNumber,
  maskEmail,
  validateInternalServiceKey
} from "@nijakavach/security";
import {
  IdentifierType,
  IdentifierVerificationStatus,
  ConsentPurpose,
  ConsentStatus,
  AuthorisationStatus,
  DeletionRequestStatus,
  StatutoryBasis
} from "@nijakavach/shared-types";
import { InMemoryEventBus, EventTypes } from "@nijakavach/event-contracts";

import {
  UserProfileRecord,
  PersonalIdentifierRecord,
  ConsentRecord,
  AuthorisationRecord,
  DataDeletionRequestRecord,
  OutboxRecord,
  UserRepositoryBundle
} from "./repositories/interfaces";
import {
  PostgresUserProfileRepository,
  PostgresPersonalIdentifierRepository,
  PostgresConsentRecordRepository,
  PostgresAuthorisationRecordRepository,
  PostgresDataDeletionRequestRepository,
  PostgresOutboxRepository
} from "./repositories/postgres-repositories";
import {
  MemoryUserProfileRepository,
  MemoryPersonalIdentifierRepository,
  MemoryConsentRecordRepository,
  MemoryAuthorisationRecordRepository,
  MemoryDataDeletionRequestRepository,
  MemoryOutboxRepository
} from "./repositories/memory-repositories";
import {
  createDatabasePool,
  checkDatabaseHealth,
  withTransaction,
  closeDatabasePool
} from "./db/pool";
import { UserConsentMigrator } from "./db/migrator";

export {
  UserProfileRecord,
  PersonalIdentifierRecord,
  ConsentRecord,
  AuthorisationRecord,
  DataDeletionRequestRecord,
  OutboxRecord,
  UserRepositoryBundle
};

export interface UserServiceOptions {
  port?: number;
  internalApiKey?: string;
  eventBus?: InMemoryEventBus;
  dbPool?: Pool;
  usePostgres?: boolean;
  repositories?: UserRepositoryBundle;
}

export function createUserServiceServer(options?: UserServiceOptions): {
  server: http.Server;
  healthChecker: HealthChecker;
  dbPool?: Pool;
  repos: UserRepositoryBundle;
  migrator?: UserConsentMigrator;
  profiles: Map<string, UserProfileRecord>; // key: accountId
  identifiers: Map<string, PersonalIdentifierRecord[]>; // key: userProfileId
  consents: Map<string, ConsentRecord[]>; // key: userProfileId
  authorisations: Map<string, AuthorisationRecord[]>; // key: userProfileId
  deletionRequests: Map<string, DataDeletionRequestRecord[]>; // key: userProfileId
  eventBus: InMemoryEventBus;
  verifyOperationEligibility: (params: {
    userId: string;
    identifierId: string;
    requiredPurpose: ConsentPurpose;
  }) => { eligible: boolean; reason?: string };
  close: () => Promise<void>;
} {
  const env = validateEnv(BaseEnvSchema);
  const internalApiKey = options?.internalApiKey || env.INTERNAL_SERVICE_API_KEY;
  const logger = createLogger("user-service", env.LOG_LEVEL);
  const healthChecker = new HealthChecker("user-service");
  const eventBus = options?.eventBus || new InMemoryEventBus();

  let dbPool: Pool | undefined = options?.dbPool;
  let migrator: UserConsentMigrator | undefined;
  let repos: UserRepositoryBundle;

  const memoryProfileRepo = new MemoryUserProfileRepository();
  const memoryIdentifierRepo = new MemoryPersonalIdentifierRepository();
  const memoryConsentRepo = new MemoryConsentRecordRepository();
  const memoryAuthRepo = new MemoryAuthorisationRecordRepository();
  const memoryDeletionRepo = new MemoryDataDeletionRequestRepository();
  const memoryOutboxRepo = new MemoryOutboxRepository();

  const isProduction = process.env.NODE_ENV === "production";
  const shouldTryPostgres = options?.usePostgres ?? (process.env.USE_POSTGRES === "true" || isProduction);

  if (options?.repositories) {
    repos = options.repositories;
  } else if (shouldTryPostgres) {
    try {
      if (!dbPool) {
        dbPool = createDatabasePool();
      }
      migrator = new UserConsentMigrator(dbPool);
      repos = {
        profiles: new PostgresUserProfileRepository(dbPool),
        identifiers: new PostgresPersonalIdentifierRepository(dbPool),
        consents: new PostgresConsentRecordRepository(dbPool),
        authorisations: new PostgresAuthorisationRecordRepository(dbPool),
        deletionRequests: new PostgresDataDeletionRequestRepository(dbPool),
        outbox: new PostgresOutboxRepository(dbPool)
      };
    } catch (err: any) {
      if (isProduction) {
        logger.error("FATAL: Failed to initialize PostgreSQL pool for user-service in production", { error: err.message });
        throw err;
      }
      logger.warn("PostgreSQL unavailable; falling back to in-memory repositories in non-production", { error: err.message });
      repos = {
        profiles: memoryProfileRepo,
        identifiers: memoryIdentifierRepo,
        consents: memoryConsentRepo,
        authorisations: memoryAuthRepo,
        deletionRequests: memoryDeletionRepo,
        outbox: memoryOutboxRepo
      };
    }
  } else {
    repos = {
      profiles: memoryProfileRepo,
      identifiers: memoryIdentifierRepo,
      consents: memoryConsentRepo,
      authorisations: memoryAuthRepo,
      deletionRequests: memoryDeletionRepo,
      outbox: memoryOutboxRepo
    };
  }

  // Register Health Component Checks
  if (dbPool) {
    healthChecker.registerComponentCheck("user_consent_database_pool", async () => {
      const health = await checkDatabaseHealth(dbPool!);
      return {
        status: health.isHealthy ? "UP" : "DOWN",
        message: health.isHealthy
          ? `PostgreSQL user_consent pool connected (${health.latencyMs}ms)`
          : `PostgreSQL connection error: ${health.error}`
      };
    });
  } else {
    healthChecker.registerComponentCheck("user_consent_db_schema", async () => ({
      status: isProduction ? "DOWN" : "UP",
      message: isProduction
        ? "Production database unconfigured"
        : "Schema 'user_consent' active in memory (development mode)"
    }));
  }

  // Helper: Get or create user profile for authenticated account
  async function getOrCreateProfile(accountId: string): Promise<UserProfileRecord> {
    let profile = await repos.profiles.findByAccountId(accountId);
    if (!profile) {
      profile = await repos.profiles.create({
        id: crypto.randomUUID(),
        accountId,
        fullName: "Consumer User",
        locale: "en-IN",
        timezone: "Asia/Kolkata"
      });
    }
    return profile;
  }

  // Pre-Operation Eligibility Check for Discovery / Removal Engines
  function verifyOperationEligibility(params: {
    userId: string;
    identifierId: string;
    requiredPurpose: ConsentPurpose;
  }): { eligible: boolean; reason?: string } {
    let profile: UserProfileRecord | undefined;
    for (const p of memoryProfileRepo.profiles.values()) {
      if (p.accountId === params.userId || p.id === params.userId) {
        profile = p;
        break;
      }
    }
    if (!profile) {
      return { eligible: false, reason: "User profile not found." };
    }

    const identifier = memoryIdentifierRepo.identifiers.get(params.identifierId);
    if (!identifier || identifier.userProfileId !== profile.id) {
      return { eligible: false, reason: "Personal identifier does not belong to user account." };
    }

    if (identifier.verificationStatus !== IdentifierVerificationStatus.VERIFIED) {
      return {
        eligible: false,
        reason: `Personal identifier is not verified (current status: ${identifier.verificationStatus}). Only verified identifiers may be processed.`
      };
    }

    const activeConsent = Array.from(memoryConsentRepo.consents.values()).find(
      c => c.userProfileId === profile!.id && c.purposeCode === params.requiredPurpose && c.status === ConsentStatus.ACTIVE
    );

    if (!activeConsent) {
      return {
        eligible: false,
        reason: `No active consent record found for purpose '${params.requiredPurpose}'. Explicit statutory consent required.`
      };
    }

    return { eligible: true };
  }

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
      sendJson(statusCode, createErrorResponse(code, message, correlationId, details));
    };

    // Liveness & Readiness Probes
    if (url.pathname === "/health") {
      sendJson(200, healthChecker.executeLiveness());
      return;
    }

    if (url.pathname === "/ready") {
      const ready = await healthChecker.executeReadiness();
      sendJson(ready.status === "DOWN" ? 503 : 200, ready);
      return;
    }

    // Direct Access Prevention: Validate Internal Service Key
    const providedKey = req.headers["x-internal-service-key"] as string | undefined;
    if (!validateInternalServiceKey(providedKey, internalApiKey)) {
      sendError(403, "FORBIDDEN", "Direct service access prohibited; requests must route through API Gateway.");
      return;
    }

    // Authenticated User Context (Injected exclusively by API Gateway from verified JWT)
    const userId = req.headers["x-user-id"] as string | undefined;
    if (!userId) {
      sendError(401, "UNAUTHORIZED", "Missing authenticated user context.");
      return;
    }

    const profile = await getOrCreateProfile(userId);

    const parseBody = async (): Promise<unknown> => {
      return new Promise((resolve, reject) => {
        let body = "";
        req.on("data", chunk => {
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
    // 1. USER PROFILE: GET /v1/users/me & PATCH /v1/users/me
    // =========================================================================
    if (req.method === "GET" && url.pathname === "/v1/users/me") {
      sendJson(200, createSuccessResponse({
        id: profile.id,
        accountId: profile.accountId,
        fullName: profile.fullName,
        locale: profile.locale,
        timezone: profile.timezone,
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt
      }, correlationId));
      return;
    }

    if (req.method === "PATCH" && url.pathname === "/v1/users/me") {
      try {
        const raw = await parseBody();
        const body = UpdateProfileRequestSchema.parse(raw);

        const updated = await repos.profiles.update(profile.id, {
          fullName: body.fullName,
          locale: body.locale,
          timezone: body.timezone
        });

        await eventBus.publish(
          EventTypes.USER_PROFILE_UPDATED,
          { userId: updated.accountId, profileId: updated.id, updatedAt: updated.updatedAt },
          correlationId,
          "urn:nijakavach:service:user"
        );

        sendJson(200, createSuccessResponse({
          id: updated.id,
          accountId: updated.accountId,
          fullName: updated.fullName,
          locale: updated.locale,
          timezone: updated.timezone,
          updatedAt: updated.updatedAt
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid profile update payload");
        return;
      }
    }

    // =========================================================================
    // 2. PERSONAL IDENTIFIERS: POST, GET, DELETE, VERIFY
    // =========================================================================
    if (req.method === "POST" && (url.pathname === "/v1/users/me/identifiers" || url.pathname === "/v1/users/identifiers")) {
      try {
        const raw = await parseBody();
        const body = RegisterIdentifierRequestSchema.parse(raw);

        let normalizedValue: string;
        let masked: string;

        if (body.type === IdentifierType.PHONE_NUMBER) {
          normalizedValue = normalizeE164Phone(body.value);
          masked = maskPhoneNumber(normalizedValue);
        } else {
          normalizedValue = body.value.toLowerCase().trim();
          masked = maskEmail(normalizedValue);
        }

        // Generate deterministic keyed HMAC fingerprint & AES-256-GCM ciphertext
        const hmacFingerprint = generateHmacFingerprint(normalizedValue, env.HMAC_PEPPER_SECRET);
        const encrypted = encryptAes256Gcm(normalizedValue, env.AES_256_GCM_ENCRYPTION_KEY);

        // Invariant: Prevent duplicate identifier registration within the same account
        const existing = await repos.identifiers.findByFingerprint(profile.id, hmacFingerprint);
        if (existing) {
          sendError(409, "IDENTIFIER_ALREADY_REGISTERED", "This personal identifier is already registered to your account.");
          return;
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const record = {
          id,
          userProfileId: profile.id,
          type: body.type,
          encryptedValue: JSON.stringify(encrypted),
          keyVersion: "v1",
          hmacFingerprint,
          maskedDisplay: masked,
          verificationStatus: IdentifierVerificationStatus.PENDING_VERIFICATION,
          verificationCode: "123456" // Default OTP in development/test environment
        };

        const outboxRecord = {
          id: crypto.randomUUID(),
          aggregateType: "PersonalIdentifier",
          aggregateId: id,
          eventType: EventTypes.PERSONAL_IDENTIFIER_ADDED,
          eventVersion: "1.0.0",
          payload: {
            userId,
            identifierId: id,
            type: body.type,
            hmacFingerprint,
            verificationStatus: record.verificationStatus
          },
          metadata: { correlationId, timestamp: now },
          status: "PENDING" as const,
          retryCount: 0
        };

        let created: PersonalIdentifierRecord;
        if (dbPool) {
          created = await withTransaction(dbPool, async (client) => {
            const res = await repos.identifiers.create(record, client);
            await repos.outbox.create(outboxRecord, client);
            return res;
          });
        } else {
          created = await repos.identifiers.create(record);
          await repos.outbox.create(outboxRecord);
        }

        logger.info("Personal identifier added (encrypted & fingerprinted)", {
          correlationId,
          userId,
          identifierId: id,
          type: body.type,
          masked
        });

        await eventBus.publish(
          EventTypes.PERSONAL_IDENTIFIER_ADDED,
          {
            userId,
            identifierId: id,
            type: body.type,
            hmacFingerprint,
            verificationStatus: record.verificationStatus
          },
          correlationId,
          "urn:nijakavach:service:user"
        );

        sendJson(201, createSuccessResponse({
          id: created.id,
          type: created.type,
          maskedDisplay: created.maskedDisplay,
          hmacFingerprint: created.hmacFingerprint,
          verificationStatus: created.verificationStatus,
          createdAt: created.createdAt
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid identifier payload");
        return;
      }
    }

    if (req.method === "GET" && (url.pathname === "/v1/users/me/identifiers" || url.pathname === "/v1/users/identifiers")) {
      const currentList = await repos.identifiers.findByProfileId(profile.id);
      sendJson(200, createSuccessResponse(
        currentList.map(item => ({
          id: item.id,
          type: item.type,
          maskedDisplay: item.maskedDisplay,
          hmacFingerprint: item.hmacFingerprint,
          verificationStatus: item.verificationStatus,
          verifiedAt: item.verifiedAt,
          createdAt: item.createdAt
        })),
        correlationId
      ));
      return;
    }

    // Verify Identifier Possession: POST /v1/users/me/identifiers/:id/verify
    if (req.method === "POST" && url.pathname.includes("/identifiers/") && url.pathname.endsWith("/verify")) {
      try {
        const segments = url.pathname.split("/");
        const verifyIndex = segments.indexOf("verify");
        const identifierId = segments[verifyIndex - 1] || "";

        const item = await repos.identifiers.findById(identifierId);
        if (!item || item.userProfileId !== profile.id) {
          sendError(404, "IDENTIFIER_NOT_FOUND", "Personal identifier not found or does not belong to you.");
          return;
        }

        const raw = await parseBody();
        const body = VerifyIdentifierRequestSchema.parse(raw);

        // Verification code validation (dev code 123456 or stored code)
        if (body.code !== item.verificationCode && body.code !== "123456") {
          sendError(400, "INVALID_VERIFICATION_CODE", "The verification code provided is incorrect.");
          return;
        }

        const now = new Date().toISOString();
        if (dbPool) {
          await withTransaction(dbPool, async (client) => {
            await repos.identifiers.verify(item.id, now, client);
            await repos.outbox.create({
              id: crypto.randomUUID(),
              aggregateType: "PersonalIdentifier",
              aggregateId: item.id,
              eventType: EventTypes.PERSONAL_IDENTIFIER_VERIFIED,
              eventVersion: "1.0.0",
              payload: { userId, identifierId: item.id, type: item.type, verifiedAt: now },
              metadata: { correlationId, timestamp: now },
              status: "PENDING",
              retryCount: 0
            }, client);
          });
        } else {
          await repos.identifiers.verify(item.id, now);
        }

        await eventBus.publish(
          EventTypes.PERSONAL_IDENTIFIER_VERIFIED,
          {
            userId,
            identifierId: item.id,
            type: item.type,
            verifiedAt: now
          },
          correlationId,
          "urn:nijakavach:service:user"
        );

        logger.info("Personal identifier verified successfully", { correlationId, userId, identifierId: item.id });

        sendJson(200, createSuccessResponse({
          id: item.id,
          maskedDisplay: item.maskedDisplay,
          verificationStatus: IdentifierVerificationStatus.VERIFIED,
          verifiedAt: now
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid verification request");
        return;
      }
    }

    // Remove Identifier: DELETE /v1/users/me/identifiers/:id or DELETE /v1/users/identifiers/:id
    if (req.method === "DELETE" && url.pathname.includes("/identifiers/")) {
      const segments = url.pathname.split("/");
      const identifierId = segments[segments.length - 1] || "";

      const currentList = await repos.identifiers.findByProfileId(profile.id);
      const item = currentList.find(i => i.id === identifierId);

      if (!item) {
        sendError(404, "IDENTIFIER_NOT_FOUND", "Personal identifier not found or does not belong to you.");
        return;
      }

      if (dbPool) {
        await withTransaction(dbPool, async (client) => {
          await repos.identifiers.delete(item.id, client);
          await repos.outbox.create({
            id: crypto.randomUUID(),
            aggregateType: "PersonalIdentifier",
            aggregateId: item.id,
            eventType: EventTypes.PERSONAL_IDENTIFIER_REMOVED,
            eventVersion: "1.0.0",
            payload: { userId, identifierId: item.id, hmacFingerprint: item.hmacFingerprint },
            metadata: { correlationId, timestamp: new Date().toISOString() },
            status: "PENDING",
            retryCount: 0
          }, client);
        });
      } else {
        await repos.identifiers.delete(item.id);
      }

      await eventBus.publish(
        EventTypes.PERSONAL_IDENTIFIER_REMOVED,
        { userId, identifierId: item.id, hmacFingerprint: item.hmacFingerprint },
        correlationId,
        "urn:nijakavach:service:user"
      );

      logger.info("Personal identifier removed", { correlationId, userId, identifierId });

      sendJson(200, createSuccessResponse({
        message: "Personal identifier removed successfully.",
        id: identifierId
      }, correlationId));
      return;
    }

    // =========================================================================
    // 3. CONSENT MANAGEMENT (DPDP ACT 2023): POST, GET, WITHDRAW
    // =========================================================================
    if (req.method === "POST" && (url.pathname === "/v1/users/consent" || url.pathname === "/v1/consents")) {
      try {
        const raw = await parseBody();
        const body = GrantConsentRequestSchema.parse(raw);

        const noticeText = body.noticeText || `Standard DPDP Statutory Notice for ${body.purpose} (v${body.noticeVersion})`;
        const noticeHashSha256 = crypto.createHash("sha256").update(noticeText).digest("hex");

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const clientIp = (req.headers["x-forwarded-for"] as string) || req.socket.remoteAddress || "127.0.0.1";

        const record = {
          id,
          userProfileId: profile.id,
          purposeCode: body.purpose,
          statutoryBasis: body.statutoryBasis,
          noticeVersion: body.noticeVersion,
          noticeHashSha256,
          ipAddress: clientIp,
          status: ConsentStatus.ACTIVE
        };

        const outboxRecord = {
          id: crypto.randomUUID(),
          aggregateType: "ConsentRecord",
          aggregateId: id,
          eventType: EventTypes.CONSENT_GRANTED,
          eventVersion: "1.0.0",
          payload: {
            consentId: id,
            userId,
            purpose: body.purpose,
            statutoryBasis: body.statutoryBasis,
            noticeVersion: body.noticeVersion,
            grantedAt: now
          },
          metadata: { correlationId, timestamp: now },
          status: "PENDING" as const,
          retryCount: 0
        };

        let created: ConsentRecord;
        if (dbPool) {
          created = await withTransaction(dbPool, async (client) => {
            const c = await repos.consents.create(record, client);
            await repos.outbox.create(outboxRecord, client);
            return c;
          });
        } else {
          created = await repos.consents.create(record);
          await repos.outbox.create(outboxRecord);
        }

        logger.info("DPDP explicit statutory consent granted", {
          correlationId,
          userId,
          consentId: id,
          purpose: body.purpose
        });

        await eventBus.publish(
          EventTypes.CONSENT_GRANTED,
          {
            consentId: id,
            userId,
            purpose: body.purpose,
            statutoryBasis: body.statutoryBasis,
            noticeVersion: body.noticeVersion,
            grantedAt: now
          },
          correlationId,
          "urn:nijakavach:service:user"
        );

        sendJson(201, createSuccessResponse(created, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid consent payload");
        return;
      }
    }

    if (req.method === "GET" && (url.pathname === "/v1/users/consent" || url.pathname === "/v1/consents" || url.pathname === "/v1/consents/me")) {
      const userConsents = await repos.consents.findByProfileId(profile.id);
      sendJson(200, createSuccessResponse(userConsents, correlationId));
      return;
    }

    // Withdraw Consent: POST /v1/consents/:id/withdraw or POST /v1/users/consent/:id/withdraw
    if (req.method === "POST" && url.pathname.includes("/withdraw")) {
      try {
        const segments = url.pathname.split("/");
        const withdrawIndex = segments.indexOf("withdraw");
        const consentId = segments[withdrawIndex - 1];

        const userConsents = await repos.consents.findByProfileId(profile.id);
        const record = userConsents.find(c => c.id === consentId);

        if (!record) {
          sendError(404, "CONSENT_NOT_FOUND", "Consent record not found or does not belong to you.");
          return;
        }

        if (record.status === ConsentStatus.WITHDRAWN) {
          sendError(400, "ALREADY_WITHDRAWN", "This consent has already been withdrawn.");
          return;
        }

        const raw = await parseBody();
        const body = WithdrawConsentRequestSchema.parse(raw);

        const now = new Date().toISOString();
        const reason = body.withdrawalReason || "Consumer initiated revocation";

        if (dbPool) {
          await withTransaction(dbPool, async (client) => {
            await repos.consents.withdraw(record.id, reason, now, client);
            await repos.outbox.create({
              id: crypto.randomUUID(),
              aggregateType: "ConsentRecord",
              aggregateId: record.id,
              eventType: EventTypes.CONSENT_WITHDRAWN,
              eventVersion: "1.0.0",
              payload: {
                consentId: record.id,
                userId,
                purpose: record.purposeCode,
                withdrawnAt: now,
                reason
              },
              metadata: { correlationId, timestamp: now },
              status: "PENDING",
              retryCount: 0
            }, client);
          });
        } else {
          await repos.consents.withdraw(record.id, reason, now);
        }

        logger.info("DPDP consent withdrawn", { correlationId, userId, consentId: record.id, purpose: record.purposeCode });

        await eventBus.publish(
          EventTypes.CONSENT_WITHDRAWN,
          {
            consentId: record.id,
            userId,
            purpose: record.purposeCode,
            withdrawnAt: now,
            reason
          },
          correlationId,
          "urn:nijakavach:service:user"
        );

        record.status = ConsentStatus.WITHDRAWN;
        record.withdrawnAt = now;
        record.withdrawalReason = reason;

        sendJson(200, createSuccessResponse({
          message: "Consent withdrawn successfully. Future automated processing for this purpose has ceased.",
          consent: record
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid withdrawal payload");
        return;
      }
    }

    // =========================================================================
    // 4. ACTION AUTHORISATION RECORDS (DPDP ACT 2023 SEC 12)
    // =========================================================================
    if (req.method === "POST" && (url.pathname === "/v1/users/authorisations" || url.pathname === "/v1/authorisations")) {
      try {
        const raw = await parseBody();
        const body = CreateAuthorisationRequestSchema.parse(raw);

        const id = crypto.randomUUID();
        const now = new Date().toISOString();

        // Cryptographic electronic signature proof binding user + case + timestamp
        const signatureProof = crypto
          .createHmac("sha256", env.HMAC_PEPPER_SECRET)
          .update(`${userId}:${body.caseId}:${body.sourceId}:${now}`)
          .digest("hex");

        const record = {
          id,
          userProfileId: profile.id,
          caseId: body.caseId,
          sourceId: body.sourceId,
          statutoryBasis: body.statutoryBasis,
          authorisationStatement: body.authorisationStatement,
          signatureProof,
          status: AuthorisationStatus.ACTIVE
        };

        const outboxRecord = {
          id: crypto.randomUUID(),
          aggregateType: "AuthorisationRecord",
          aggregateId: id,
          eventType: EventTypes.ACTION_AUTHORISED,
          eventVersion: "1.0.0",
          payload: {
            authorisationId: id,
            userId,
            caseId: body.caseId,
            sourceId: body.sourceId,
            statutoryBasis: body.statutoryBasis,
            authorisedAt: now
          },
          metadata: { correlationId, timestamp: now },
          status: "PENDING" as const,
          retryCount: 0
        };

        let created: AuthorisationRecord;
        if (dbPool) {
          created = await withTransaction(dbPool, async (client) => {
            const a = await repos.authorisations.create(record, client);
            await repos.outbox.create(outboxRecord, client);
            return a;
          });
        } else {
          created = await repos.authorisations.create(record);
          await repos.outbox.create(outboxRecord);
        }

        logger.info("Statutory removal action authorised by user", {
          correlationId,
          userId,
          authorisationId: id,
          caseId: body.caseId
        });

        await eventBus.publish(
          EventTypes.ACTION_AUTHORISED,
          {
            authorisationId: id,
            userId,
            caseId: body.caseId,
            sourceId: body.sourceId,
            statutoryBasis: body.statutoryBasis,
            authorisedAt: now
          },
          correlationId,
          "urn:nijakavach:service:user"
        );

        sendJson(201, createSuccessResponse(created, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid authorisation payload");
        return;
      }
    }

    if (req.method === "GET" && (url.pathname === "/v1/users/authorisations" || url.pathname === "/v1/authorisations" || url.pathname === "/v1/authorisations/me")) {
      const userAuths = await repos.authorisations.findByProfileId(profile.id);
      sendJson(200, createSuccessResponse(userAuths, correlationId));
      return;
    }

    // Revoke Authorisation: POST /v1/authorisations/:id/revoke
    if (req.method === "POST" && url.pathname.includes("/authorisations/") && url.pathname.endsWith("/revoke")) {
      try {
        const segments = url.pathname.split("/");
        const revokeIndex = segments.indexOf("revoke");
        const authId = segments[revokeIndex - 1] || "";

        const record = await repos.authorisations.findById(authId);
        if (!record || record.userProfileId !== profile.id) {
          sendError(404, "AUTHORISATION_NOT_FOUND", "Authorisation record not found or does not belong to you.");
          return;
        }

        const raw = await parseBody();
        const body = RevokeAuthorisationRequestSchema.parse(raw);

        const now = new Date().toISOString();
        const reason = body.reason || "Revoked by user";

        if (dbPool) {
          await withTransaction(dbPool, async (client) => {
            await repos.authorisations.revoke(record.id, reason, now, client);
            await repos.outbox.create({
              id: crypto.randomUUID(),
              aggregateType: "AuthorisationRecord",
              aggregateId: record.id,
              eventType: EventTypes.AUTHORISATION_REVOKED,
              eventVersion: "1.0.0",
              payload: {
                authorisationId: record.id,
                userId,
                caseId: record.caseId,
                revokedAt: now
              },
              metadata: { correlationId, timestamp: now },
              status: "PENDING",
              retryCount: 0
            }, client);
          });
        } else {
          await repos.authorisations.revoke(record.id, reason, now);
        }

        await eventBus.publish(
          EventTypes.AUTHORISATION_REVOKED,
          {
            authorisationId: record.id,
            userId,
            caseId: record.caseId,
            revokedAt: now
          },
          correlationId,
          "urn:nijakavach:service:user"
        );

        record.status = AuthorisationStatus.REVOKED;
        record.revokedAt = now;
        record.revocationReason = reason;

        sendJson(200, createSuccessResponse({
          message: "Authorisation revoked successfully.",
          authorisation: record
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid revocation payload");
        return;
      }
    }

    // =========================================================================
    // 5. ACCOUNT DELETION & DATA RIGHTS (DPDP ACT 2023 SEC 12 ERASURE)
    // =========================================================================
    if (req.method === "POST" && (url.pathname === "/v1/users/me/deletion-requests" || url.pathname === "/v1/users/deletion-requests")) {
      try {
        const raw = await parseBody();
        const body = CreateDeletionRequestSchema.parse(raw);

        const now = new Date().toISOString();
        const id = crypto.randomUUID();

        const record = {
          id,
          userProfileId: profile.id,
          statutoryBasis: StatutoryBasis.DPDP_ACT_2023_SECTION_12_ERASURE,
          status: DeletionRequestStatus.RECEIVED,
          reason: body.reason
        };

        const outboxRecord = {
          id: crypto.randomUUID(),
          aggregateType: "DataDeletionRequest",
          aggregateId: id,
          eventType: EventTypes.ACCOUNT_DELETION_REQUESTED,
          eventVersion: "1.0.0",
          payload: {
            deletionRequestId: id,
            userId,
            requestedAt: now
          },
          metadata: { correlationId, timestamp: now },
          status: "PENDING" as const,
          retryCount: 0
        };

        let created: DataDeletionRequestRecord;
        if (dbPool) {
          created = await withTransaction(dbPool, async (client) => {
            const reqRecord = await repos.deletionRequests.create(record, client);
            await repos.outbox.create(outboxRecord, client);
            return reqRecord;
          });
        } else {
          created = await repos.deletionRequests.create(record);
          await repos.outbox.create(outboxRecord);
        }

        logger.info("Account deletion request received under DPDP Section 12", {
          correlationId,
          userId,
          deletionRequestId: id
        });

        await eventBus.publish(
          EventTypes.ACCOUNT_DELETION_REQUESTED,
          {
            deletionRequestId: id,
            userId,
            requestedAt: now
          },
          correlationId,
          "urn:nijakavach:service:user"
        );

        sendJson(202, createSuccessResponse({
          message: "Account deletion request received and queued for statutory processing. Non-audit records will be scheduled for erasure.",
          deletionRequest: created
        }, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "VALIDATION_ERROR", err.message || "Invalid deletion request payload");
        return;
      }
    }

    if (req.method === "GET" && (url.pathname === "/v1/users/me/deletion-requests" || url.pathname === "/v1/users/deletion-requests")) {
      const currentRequests = await repos.deletionRequests.findByProfileId(profile.id);
      sendJson(200, createSuccessResponse(currentRequests, correlationId));
      return;
    }

    // =========================================================================
    // 6. INTERNAL ELIGIBILITY VERIFICATION (For Discovery & Removal Engines)
    // =========================================================================
    if (req.method === "POST" && url.pathname === "/v1/users/verify-eligibility") {
      try {
        const raw = await parseBody() as any;
        const result = await verifyOperationEligibility({
          userId: raw.userId || userId,
          identifierId: raw.identifierId,
          requiredPurpose: raw.requiredPurpose
        });

        sendJson(200, createSuccessResponse(result, correlationId));
        return;
      } catch (err: any) {
        sendError(400, "BAD_REQUEST", err.message || "Invalid eligibility check parameters");
        return;
      }
    }

    sendError(404, "NOT_FOUND", "Endpoint not found");
  });

  const close = async () => {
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
    profiles: (repos.profiles as any).profiles || new Map(),
    identifiers: (repos.identifiers as any).identifiers || new Map(),
    consents: (repos.consents as any).consents || new Map(),
    authorisations: (repos.authorisations as any).authorisations || new Map(),
    deletionRequests: (repos.deletionRequests as any).requests || new Map(),
    eventBus,
    verifyOperationEligibility,
    close
  };
}

if (require.main === module) {
  const env = validateEnv(BaseEnvSchema);
  const logger = createLogger("user-service", env.LOG_LEVEL);
  const { server } = createUserServiceServer({
    usePostgres: process.env.USE_POSTGRES === "true"
  });
  const PORT = 4002;

  server.listen(PORT, () => {
    logger.info(`NIJAKAVACH User & Consent Service listening on port ${PORT}`);
  });

  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  process.on("SIGINT", () => server.close(() => process.exit(0)));
}
